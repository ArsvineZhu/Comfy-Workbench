//go:build windows

package main

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"context"
	"slices"
	"sync/atomic"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func runPlatformShell(ctx context.Context, cfg host.DesktopConfig, bridge *DesktopBridge) error {
	var quitting atomic.Bool
	var mainWin *application.WebviewWindow
	showWin := func() {
		if mainWin != nil {
			mainWin.Show()
			mainWin.Focus()
		}
	}
	app := application.New(application.Options{
		Name: "Comfy Workbench", Description: "Comfy Workbench Desktop Host",
		Services:     []application.Service{application.NewServiceWithOptions(bridge, application.ServiceOptions{MarshalError: bridge.core.MarshalError})},
		MarshalError: bridge.core.MarshalError,
		Assets:       application.AssetOptions{Handler: host.NewAssetHandler(host.ResolveStaticFS(cfg), bridge.core)},
		Windows:      application.WindowsOptions{DisableQuitOnLastWindowClosed: true},
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: bridge.core.SingleInstanceID(),
			OnSecondInstanceLaunch: func(d application.SecondInstanceData) {
				if !slices.Contains(d.Args, "--background") {
					showWin()
				}
			},
		},
		OnShutdown: bridge.core.Close,
	})
	mainWin = app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name: "main", Title: "Comfy Workbench", Width: 1440, Height: 920, MinWidth: 960, MinHeight: 640,
		Hidden: cfg.Background, EnableFileDrop: true, ZoomControlEnabled: true, URL: "/",
	})
	mainWin.RegisterHook(events.Common.WindowClosing, func(ev *application.WindowEvent) {
		if !quitting.Load() && bridge.core.HasActiveJobs() {
			ev.Cancel()
			mainWin.Hide()
			return
		}
		quitting.Store(true)
		app.Quit()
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
	tray, trayMenu := app.SystemTray.New(), application.NewMenu()
	tray.SetTooltip("Comfy Workbench")
	trayMenu.Add("Open Comfy Workbench").OnClick(func(_ *application.Context) { showWin() })
	trayMenu.AddSeparator()
	trayMenu.Add("Quit").OnClick(func(_ *application.Context) { quitting.Store(true); app.Quit() })
	tray.SetMenu(trayMenu)
	tray.OnClick(showWin)
	bridge.core.StartEventPump(ctx, func(name string, payload any) { app.Event.Emit(name, payload) })
	if cfg.SelfCheck {
		return nil
	}
	return app.Run()
}
