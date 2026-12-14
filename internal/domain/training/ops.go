package training

import (
	"context"
	"strings"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
)

type emptyInput struct{}

func projectRef(name string) *contract.ResourceRef {
	if clean := strings.TrimSpace(name); clean != "" {
		return &contract.ResourceRef{Kind: contract.ResLoraProject, ID: clean}
	}
	return nil
}

func projRes[T any](nameOf func(T) string) func(any) *contract.ResourceRef {
	return func(in any) *contract.ResourceRef {
		v, ok := in.(T)
		if !ok {
			return nil
		}
		return projectRef(nameOf(v))
	}
}

func projProp[T any](action string, labelOf func(T) string) *catalog.ProposableSpec {
	return &catalog.ProposableSpec{
		Title:   func(in any) string { v, _ := in.(T); return action + " " + labelOf(v) },
		Summary: func(in any) string { v, _ := in.(T); return action + " for LoRA project " + labelOf(v) },
	}
}

func regLora[In, Out any](cat *catalog.Catalog, name, summary string, req auth.Requirement, risk catalog.RiskLevel, pos []string, jobKind string, res func(any) *contract.ResourceRef, prop *catalog.ProposableSpec, fn func(context.Context, auth.Access, In) (Out, error)) {
	catalog.Register(cat, catalog.Descriptor{Name: name, Summary: summary, Req: req, Risk: risk, Positional: pos, JobKind: jobKind, Resource: res, Proposable: prop},
		func(ctx context.Context, x *catalog.CallCtx, in In) (Out, error) { return fn(ctx, x.Access, in) })
}

// RegisterCatalog registers all LoRA/LoCon training operations with explicit Access (Req), Risk, and Proposable specs.
func (s *Service) RegisterCatalog(cat *catalog.Catalog) {
	rd := auth.Area(contract.AreaLora, contract.PermRead)
	wr := auth.Area(contract.AreaLora, contract.PermWrite)
	pRes := projRes(func(v contract.LoraProjectNameInput) string { return v.ProjectName })
	pPos := []string{"projectName"}

	regLora(cat, "lora.baseModels", "List available SDXL base checkpoints for LoRA and LoCon training", rd, catalog.RiskRead, nil, "", nil, nil,
		func(ctx context.Context, a auth.Access, _ emptyInput) ([]contract.ModelSpec, error) {
			return s.ListBaseModels(ctx, a)
		})
	regLora(cat, "lora.projects.list", "List all LoRA and LoCon training projects", rd, catalog.RiskRead, nil, "", nil, nil,
		func(ctx context.Context, a auth.Access, _ emptyInput) ([]contract.LoraProjectSummary, error) {
			return s.ListProjects(ctx, a)
		})
	regLora(cat, "lora.projects.get", "Get full LoRA project configuration and dataset items", rd, catalog.RiskRead, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (contract.LoraProjectDetail, error) {
			return s.GetProject(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.projects.create", "Create a new LoRA or LoCon training project", wr, catalog.RiskNormal, []string{"name"}, "", nil, nil, s.CreateProject)
	regLora(cat, "lora.projects.updateConfig", "Update LoRA project preset, prediction type, trigger word, or hyperparameters", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraUpdateConfigInput) string { return v.ProjectName }),
		projProp("Update training config", func(v contract.LoraUpdateConfigInput) string { return v.ProjectName }), s.UpdateProjectConfig)
	regLora(cat, "lora.projects.delete", "Delete a LoRA training project", wr, catalog.RiskNormal, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (map[string]bool, error) {
			return s.DeleteProject(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.items.batchUpsert", "Add or update multiple dataset items in a LoRA project", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraBatchUpsertItemsInput) string { return v.ProjectName }),
		projProp("Upsert dataset items", func(v contract.LoraBatchUpsertItemsInput) string { return v.ProjectName }), s.BatchUpsertItems)
	regLora(cat, "lora.items.update", "Update caption override, exclusion status, group folder, or masks for a dataset item", wr, catalog.RiskNormal, []string{"projectName", "sha256"}, "",
		projRes(func(v contract.LoraUpdateItemInput) string { return v.ProjectName }),
		projProp("Update dataset item", func(v contract.LoraUpdateItemInput) string { return v.SHA256 + " in " + v.ProjectName }), s.UpdateItem)
	regLora(cat, "lora.items.batchTag", "Batch add, remove, or replace caption tags across project items", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraBatchTagInput) string { return v.ProjectName }),
		projProp("Batch update tags", func(v contract.LoraBatchTagInput) string { return v.ProjectName }), s.BatchTagItems)
	regLora(cat, "lora.items.delete", "Remove dataset items from a LoRA project", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraDeleteItemsInput) string { return v.ProjectName }),
		projProp("Delete dataset items", func(v contract.LoraDeleteItemsInput) string { return v.ProjectName }), s.DeleteItems)
	regLora(cat, "lora.tag", "Run batch vision auto-tagging across all active items in a LoRA project", wr, catalog.RiskNormal, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (contract.LoraProjectDetail, error) {
			return s.AutoTagProject(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.watermarkScan", "Run batch YOLO11 watermark detection across all active items in a LoRA project", wr, catalog.RiskNormal, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (contract.LoraProjectDetail, error) {
			return s.ScanProjectWatermarks(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.audit", "Audit dataset for dHash duplicates, SDXL buckets, low resolution, and blacklisted tags", rd, catalog.RiskRead, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (contract.DatasetAuditReport, error) {
			return s.Audit(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.calibrate", "Compute CIE Lab luminance/chromaticity balance and lighting regime distribution", rd, catalog.RiskRead, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (contract.ColorCalibrationReport, error) {
			return s.Calibrate(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.calibrationOverride", "Save manual CIE Lab color calibration overrides for a LoRA project", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraCalibrationOverrideInput) string { return v.ProjectName }),
		projProp("Update calibration override", func(v contract.LoraCalibrationOverrideInput) string { return v.ProjectName }), s.SetCalibrationOverride)
	regLora(cat, "lora.prepare", "Materialize sd-scripts dataset directory, RGBA watermark alpha masks, and TOML configs", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraPrepareInput) string { return v.ProjectName }), nil, s.Prepare)
	regLora(cat, "lora.plan", "Compute VRAM-aware batch size, gradient accumulation, step schedule, and V-Pred flags", rd, catalog.RiskRead, pPos, "",
		projRes(func(v contract.LoraPlanInput) string { return v.ProjectName }), nil, s.Plan)
	regLora(cat, "lora.colab.readiness", "Probe remote Colab training environment, Drive mount, GPU VRAM, and detached train.pid", rd, catalog.RiskRead, pPos, "", pRes, nil,
		func(ctx context.Context, a auth.Access, in contract.LoraProjectNameInput) (contract.ColabReadinessView, error) {
			return s.ColabReadiness(ctx, a, in.ProjectName)
		})
	regLora(cat, "lora.colab.train", "Package dataset, upload chunks, and start detached LoRA/LoCon training on Google Colab", wr, catalog.RiskProtected, pPos, jobKindColabTrain,
		projRes(func(v contract.LoraColabTrainInput) string { return v.ProjectName }), nil, s.StartColabTrain)
	regLora(cat, "lora.colab.sync", "Poll detached Colab training logs and sync remote .safetensors checkpoints", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraColabSyncInput) string { return v.ProjectName }), nil, s.SyncColabOutputs)
	regLora(cat, "lora.colab.fetchModels", "Pre-fetch required SDXL base checkpoints onto remote Google Colab storage", wr, catalog.RiskNormal, pPos, "",
		projRes(func(v contract.LoraColabFetchModelsInput) string { return v.ProjectName }), nil, s.FetchColabModels)
}
