package models

import (
	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
	"context"
)

type ListModelsInput struct {
	Group         string `json:"group,omitempty"`
	Tier          string `json:"tier,omitempty"`
	InstalledOnly bool   `json:"installedOnly,omitempty"`
}

type ListModelsOutput struct {
	Items []contract.ModelEntry `json:"items"`
}

type StageProfilesOutput struct {
	Profiles []contract.StageProfileView `json:"profiles"`
}

type VisionSpecsOutput struct {
	Specs []contract.VisionModelSpec `json:"specs"`
}

type VerifyModelInput struct {
	ID string `json:"id"`
}

type UpsertModelInput struct {
	Spec      contract.ModelSpec `json:"spec"`
	LocalPath string             `json:"localPath,omitempty"`
}

type DeleteModelInput struct {
	ID         string `json:"id"`
	RemoveFile bool   `json:"removeFile,omitempty"`
}

// Register binds all models capabilities onto the host Catalog with explicit Access and Risk levels.
func (s *Service) Register(cat *catalog.Catalog) error {
	modelsR := auth.Area(contract.AreaModels, contract.PermRead)
	modelsW := auth.Area(contract.AreaModels, contract.PermWrite)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "models.list",
			Summary: "List tracked and installed models",
			Req:     modelsR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in ListModelsInput) (ListModelsOutput, error) {
			items, err := s.ListModels(ctx, in.Group, in.Tier, in.InstalledOnly)
			return ListModelsOutput{Items: items}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "models.stageProfiles",
			Summary: "List stage profiles and tiered deduplicated model sets",
			Req:     modelsR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (StageProfilesOutput, error) {
			profiles, err := s.StageProfiles(ctx)
			return StageProfilesOutput{Profiles: profiles}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "models.visionSpecs",
			Summary: "List vision ONNX model specifications and local readiness",
			Req:     modelsR,
			Risk:    catalog.RiskRead,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (VisionSpecsOutput, error) {
			specs, err := s.VisionSpecs(ctx)
			return VisionSpecsOutput{Specs: specs}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "models.scan",
			Summary: "Scan local ComfyUI and vision model directories",
			Req:     modelsW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, _ catalog.EmptyInput) (ListModelsOutput, error) {
			items, err := s.ScanInventory(ctx)
			return ListModelsOutput{Items: items}, err
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "models.verify",
			Summary:    "Verify local model file integrity via SHA-256",
			Req:        modelsW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"id"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in VerifyModelInput) (contract.ModelEntry, error) {
			return s.VerifyModel(ctx, in.ID)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:    "models.upsert",
			Summary: "Insert or update a model entry in the inventory",
			Req:     modelsW,
			Risk:    catalog.RiskNormal,
		},
		func(ctx context.Context, _ *catalog.CallCtx, in UpsertModelInput) (contract.ModelEntry, error) {
			return s.UpsertModel(ctx, in.Spec, in.LocalPath)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "models.delete",
			Summary:    "Delete a model entry from inventory",
			Req:        modelsW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"id"},
		},
		func(ctx context.Context, _ *catalog.CallCtx, in DeleteModelInput) (catalog.AckOutput, error) {
			return catalog.AckOutput{OK: true}, s.DeleteModel(ctx, in.ID, in.RemoveFile)
		},
	)
	catalog.Register(
		cat,
		catalog.Descriptor{
			Name:       "models.download",
			Summary:    "Enqueue a resumable background model download with SHA-256 verification",
			Req:        modelsW,
			Risk:       catalog.RiskNormal,
			Positional: []string{"id"},
			JobKind:    contract.JobModelDownload,
		},
		func(ctx context.Context, x *catalog.CallCtx, in contract.ModelDownloadPayload) (contract.JobView, error) {
			var callerID string
			if x != nil {
				callerID = x.Access.CallerID()
			}
			return s.EnqueueDownload(ctx, callerID, in)
		},
	)
	return nil
}
