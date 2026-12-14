package vision

import (
	"context"
	"strings"

	"comfy-workbench/internal/auth"
	"comfy-workbench/internal/catalog"
	"comfy-workbench/internal/contract"
)

func assetRes[T any](shaOf func(T) string) func(any) *contract.ResourceRef {
	return func(in any) *contract.ResourceRef {
		v, ok := in.(T)
		if !ok {
			return nil
		}
		if clean := strings.ToLower(strings.TrimSpace(shaOf(v))); clean != "" {
			return &contract.ResourceRef{Kind: contract.ResAsset, ID: clean}
		}
		return nil
	}
}

func regVision[In, Out any](cat *catalog.Catalog, name, summary string, req auth.Requirement, risk catalog.RiskLevel, pos []string, res func(any) *contract.ResourceRef, prop *catalog.ProposableSpec, fn func(context.Context, auth.Access, In) (Out, error)) {
	catalog.Register(cat, catalog.Descriptor{Name: name, Summary: summary, Req: req, Risk: risk, Positional: pos, Resource: res, Proposable: prop},
		func(ctx context.Context, x *catalog.CallCtx, in In) (Out, error) { return fn(ctx, x.Access, in) })
}

// RegisterCatalog registers all vision domain operations with explicit Access (Req) and Risk levels.
func (s *Service) RegisterCatalog(cat *catalog.Catalog) {
	rd := auth.Area(contract.AreaAssets, contract.PermRead)
	wr := auth.Area(contract.AreaAssets, contract.PermWrite)

	regVision(cat, "vision.nsfw.check", "Evaluate fail-closed content safety status for an asset", rd, catalog.RiskRead, []string{"sha256"},
		assetRes(func(v contract.VisionNsfwCheckInput) string { return v.SHA256 }), nil,
		func(ctx context.Context, a auth.Access, in contract.VisionNsfwCheckInput) (contract.MediaPolicyDecision, error) {
			return s.MediaPolicyBlocked(ctx, a, in.SHA256, in.Policy)
		})
	regVision(cat, "vision.nsfw.scan", "Run fast metadata/pixel screening or PixAI ONNX safety evaluation across assets", wr, catalog.RiskNormal, nil, nil, nil, s.ScanNSFW)
	regVision(cat, "vision.nsfw.setOverride", "Set or clear a manual user content safety override for an asset", wr, catalog.RiskNormal, []string{"sha256", "level"},
		assetRes(func(v contract.VisionNsfwOverrideInput) string { return v.SHA256 }), nil, s.SetNSFWOverride)
	regVision(cat, "vision.nsfw.evaluate", "Compute precision and recall of active NSFW thresholds against a labeled CSV", auth.OwnerOnly(), catalog.RiskRead, []string{"csvPath"}, nil, nil,
		func(ctx context.Context, a auth.Access, in contract.VisionNsfwEvaluateInput) (contract.NsfwEvaluationReport, error) {
			return s.EvaluateNSFW(ctx, a, in.CSVPath)
		})
	regVision(cat, "vision.analyze", "Run PixAI auto-tagging, U2-Net subject mask extraction, and Oklab palette analysis", wr, catalog.RiskNormal, []string{"sha256"},
		assetRes(func(v contract.VisionAnalyzeInput) string { return v.SHA256 }), nil, s.Analyze)
	regVision(cat, "vision.watermarks.detect", "Detect watermark candidate bounding boxes using YOLO11 ONNX", wr, catalog.RiskNormal, []string{"sha256"},
		assetRes(func(v contract.VisionWatermarkDetectInput) string { return v.SHA256 }), nil, s.DetectWatermarks)
	regVision(cat, "vision.watermarks.update", "Save confirmed normalized watermark mask rectangles for an asset", wr, catalog.RiskNormal, []string{"sha256"},
		assetRes(func(v contract.VisionWatermarkUpdateInput) string { return v.SHA256 }),
		&catalog.ProposableSpec{
			Title: func(in any) string {
				v, _ := in.(contract.VisionWatermarkUpdateInput)
				return "Update watermark masks on " + v.SHA256
			},
			Summary: func(in any) string {
				v, _ := in.(contract.VisionWatermarkUpdateInput)
				return "Update confirmed watermark rectangles for " + v.SHA256
			},
		}, s.UpdateWatermarks)
	regVision(cat, "vision.characterColors.extract", "Extract dominant non-skin character color roles using isolated CV worker", wr, catalog.RiskNormal, []string{"sha256"},
		assetRes(func(v contract.VisionCharacterColorsInput) string { return v.SHA256 }), nil, s.ExtractCharacterColors)
	regVision(cat, "vision.palette.recompute", "Recompute Oklab color palettes for an asset", wr, catalog.RiskNormal, []string{"sha256"},
		assetRes(func(v contract.VisionPaletteRecomputeInput) string { return v.SHA256 }), nil, s.RecomputePalette)
	regVision(cat, "vision.unload", "Unload cached ONNX Runtime sessions from the warm vision worker", auth.Area(contract.AreaCompute, contract.PermWrite), catalog.RiskNormal, []string{"modelKind"}, nil, nil, s.Unload)
}
