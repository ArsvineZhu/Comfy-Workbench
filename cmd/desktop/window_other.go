//go:build !windows

package main

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"context"
	"fmt"
	"io/fs"
	"reflect"
	"slices"
)

func runPlatformShell(ctx context.Context, cfg host.DesktopConfig, bridge *DesktopBridge) error {
	bridge.core.BindDialogs(func(_ contract.FileDialogOpts) ([]string, error) { return []string{}, nil }, func(_ string) (string, error) { return "", nil })
	staticFS := host.ResolveStaticFS(cfg)
	_ = host.NewAssetHandler(staticFS, bridge.core)
	_ = bridge.core.SingleInstanceID()
	_ = bridge.core.HasActiveJobs()
	if cfg.SelfCheck {
		if _, err := fs.Stat(staticFS, "index.html"); err != nil {
			return err
		}
		ptrType := reflect.TypeOf(bridge)
		elemType := ptrType.Elem()
		var fqns []string
		for i := range ptrType.NumMethod() {
			fqns = append(fqns, fmt.Sprintf("%s.%s.%s", elemType.PkgPath(), elemType.Name(), ptrType.Method(i).Name))
		}
		slices.Sort(fqns)
		want := []string{"main.DesktopBridge.BootStatus", "main.DesktopBridge.Dispatch", "main.DesktopBridge.PickDirectory", "main.DesktopBridge.PickFiles"}
		if !slices.Equal(fqns, want) {
			return fmt.Errorf("unexpected Wails FQN method set: got %v, want %v", fqns, want)
		}
		if boot := bridge.BootStatus(ctx); boot.Status.Kind == contract.HostReady {
			if _, err := bridge.Dispatch(ctx, "status", "{}"); err != nil {
				return err
			}
		} else if boot.BootError != nil {
			_ = bridge.core.MarshalError(*boot.BootError)
		}
		_, _ = bridge.PickFiles(contract.FileDialogOpts{Title: "check"})
		_, _ = bridge.PickDirectory("check")
		return nil
	}
	bridge.core.StartEventPump(ctx, func(_ string, _ any) {})
	<-ctx.Done()
	return nil
}
