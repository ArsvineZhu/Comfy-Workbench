package compute

import (
	"comfy-workbench/internal/contract"
	"context"
)

// ProfileResolver resolves manifest stage profiles and vision model readiness without importing domain/models.
type ProfileResolver interface {
	ResolveStageProfile(ctx context.Context, name string) (contract.StageProfileView, error)
	ListVisionModels(ctx context.Context) ([]contract.VisionModelSpec, error)
}

// Deps bundles optional cross-domain consumer ports and local runtime defaults for compute.Service.
type Deps struct {
	Models    ProfileResolver
	ComfyRoot string
	PythonExe string
}
