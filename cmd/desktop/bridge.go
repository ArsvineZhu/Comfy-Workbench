package main

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"context"
	"encoding/json"
)

type DesktopBridge struct {
	core *host.DesktopBridge
}

func NewDesktopBridge(ctx context.Context, cfg host.DesktopConfig) *DesktopBridge {
	return &DesktopBridge{core: host.NewDesktopBridge(ctx, cfg)}
}

func (b *DesktopBridge) BootStatus(ctx context.Context) host.BootStatusView {
	return b.core.BootStatus(ctx)
}

func (b *DesktopBridge) Dispatch(ctx context.Context, name string, rawInput string) (json.RawMessage, error) {
	return b.core.Dispatch(ctx, name, rawInput)
}

func (b *DesktopBridge) PickFiles(opts contract.FileDialogOpts) ([]string, error) {
	return b.core.PickFiles(opts)
}

func (b *DesktopBridge) PickDirectory(title string) (string, error) {
	return b.core.PickDirectory(title)
}
