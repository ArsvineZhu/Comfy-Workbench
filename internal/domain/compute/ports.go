package compute

import (
	"context"

	"comfy-workbench/internal/contract"
)

// ProfileResolver resolves manifest stage profiles and vision model readiness without importing domain/models.
type ProfileResolver interface {
	ResolveStageProfile(ctx context.Context, name string) (contract.StageProfileView, error)
	ListVisionModels(ctx context.Context) ([]contract.VisionModelSpec, error)
}

// Deps bundles optional cross-domain consumer ports for compute.Service.
type Deps struct {
	Models ProfileResolver
}
