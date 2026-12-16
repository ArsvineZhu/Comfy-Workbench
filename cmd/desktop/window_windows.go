//go:build windows

package main

import (
	"cmp"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"context"
	_ "embed"
	"os"
	"slices"
	"strings"
	"sync/atomic"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	"golang.org/x/sys/windows"
)

//go:embed assets/icon.png
var trayIconPNG []byte

func runPlatformShell(ctx context.Context, cfg host.DesktopConfig, bridge *DesktopBridge) error {
	var quitting atomic.Bool
	var mainWin *application.WebviewWindow
	showWin := func() {
		if mainWin != nil {
			mainWin.Show()
			mainWin.Focus()
		}
	}
	winOpts := application.WindowsOptions{
		DisableQuitOnLastWindowClosed: true,
		WebviewUserDataPath:           cmp.Or(strings.TrimSpace(cfg.WebviewUserDataPath), strings.TrimSpace(os.Getenv("WEBVIEW2_USER_DATA_FOLDER"))),
		AdditionalBrowserArgs:         strings.Fields(cmp.Or(strings.TrimSpace(cfg.WebviewArgs), strings.TrimSpace(os.Getenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")))),
	}
	app := application.New(application.Options{
		Name: "Comfy Workbench", Description: "Comfy Workbench Desktop Host",
		Services:     []application.Service{application.NewServiceWithOptions(bridge, application.ServiceOptions{MarshalError: bridge.core.MarshalError})},
		MarshalError: bridge.core.MarshalError,
		Assets:       application.AssetOptions{Handler: host.NewAssetHandler(host.ResolveStaticFS(cfg), bridge.core)},
		Windows:      winOpts,
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: bridge.core.SingleInstanceID(),
			OnSecondInstanceLaunch: func(d application.SecondInstanceData) {
				if !slices.Contains(d.Args, "--background") {
					showWin()
				}
			},
		},
		OnShutdown: func() {
			quitting.Store(true)
			bridge.core.Close()
		},
	})
	requestQuit := func() {
		if quitting.CompareAndSwap(false, true) {
			go app.Quit()
		}
	}
	mainWin = app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: "main", Title: "Comfy Workbench", Width: 1440, Height: 920, MinWidth: 960, MinHeight: 640,
		BackgroundColour: application.NewRGBA(15, 17, 23, 255),
		Hidden:           cfg.Background, EnableFileDrop: true, ZoomControlEnabled: false, URL: "/",
	})
	mainWin.RegisterHook(events.Common.WindowClosing, func(ev *application.WindowEvent) {
		if !quitting.Load() && bridge.core.HasActiveJobs() {
			ev.Cancel()
			mainWin.Hide()
			return
		}
		requestQuit()
	})
	bridge.core.BindDialogs(
		func(opts contract.FileDialogOpts) ([]string, error) {
			dlg := app.Dialog.OpenFile().CanChooseFiles(true).CanChooseDirectories(false).AttachToWindow(mainWin)
			if opts.Title != "" {
				dlg.SetTitle(opts.Title)
			}
			for _, f := range opts.Filters {
				dlg.AddFilter(f.DisplayName, f.Pattern)
			}
			if opts.Multiple {
				return dlg.PromptForMultipleSelection()
			}
			chosen, err := dlg.PromptForSingleSelection()
			if err != nil || chosen == "" {
				return []string{}, err
			}
			return []string{chosen}, nil
		},
		func(title string) (string, error) {
			dlg := app.Dialog.OpenFile().CanChooseFiles(false).CanChooseDirectories(true).CanCreateDirectories(true).AttachToWindow(mainWin)
			if title != "" {
				dlg.SetTitle(title)
			}
			return dlg.PromptForSingleSelection()
		},
	)
	tray := app.SystemTray.New()
	trayMenu := application.NewMenu()
	tray.SetIcon(trayIconPNG)
	tray.SetTooltip("Comfy Workbench")
	trayMenu.Add("Open Comfy Workbench").OnClick(func(_ *application.Context) { showWin() })
	trayMenu.AddSeparator()
	trayMenu.Add("Quit").OnClick(func(_ *application.Context) { requestQuit() })
	tray.SetMenu(trayMenu)
	tray.OnClick(showWin)
	bridge.core.StartEventPump(ctx, func(name string, payload any) {
		if !quitting.Load() {
			app.Event.Emit(name, payload)
		}
	})
	if cfg.SelfCheck {
		return nil
	}
	err := app.Run()
	bridge.core.Close()
	code := uint32(0)
	if err != nil {
		_, _ = os.Stderr.WriteString("desktop runtime error: " + err.Error() + "\n")
		code = 1
	}
	// Work around Wails v3.1.0 Windows ExitProcess -> DllMain callback crash (#6645)
	// after all Go resources, locks, workers, and SQLite handles have cleanly closed.
	_ = windows.TerminateProcess(windows.CurrentProcess(), code)
	return err
}
