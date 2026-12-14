//go:build !windows

package main

import (
	"comfy-workbench/internal/contract"
	"context"
	"io/fs"
)

func runPlatformShell(ctx context.Context, cfg DesktopConfig, bridge *DesktopBridge) error {
	bridge.BindDialogs(func(_ contract.FileDialogOpts) ([]string, error) { return []string{}, nil }, func(_ string) (string, error) { return "", nil })
	staticFS := resolveStaticFS(cfg)
	_, _, _ = NewAssetHandler(staticFS, bridge), bridge.SingleInstanceID(), bridge.HasActiveJobs()
	if cfg.SelfCheck {
		if _, err := fs.Stat(staticFS, "index.html"); err != nil {
			return err
		}
		if boot := bridge.BootStatus(ctx); boot.Status.Kind == contract.HostReady {
			if _, err := bridge.Dispatch(ctx, "status", "{}"); err != nil {
				return err
			}
		} else if boot.BootError != nil {
			_ = bridge.MarshalError(*boot.BootError)
		}
		_, _ = bridge.PickFiles(contract.FileDialogOpts{Title: "check"})
		_, _ = bridge.PickDirectory("check")
		return nil
	}
	bridge.StartEventPump(ctx, func(_ string, _ any) {})
	<-ctx.Done()
	return nil
}
