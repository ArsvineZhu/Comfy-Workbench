package training

import (
	"comfy-workbench/internal/adapter/colab"
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/work"
	"context"
)

// AssetVault resolves content-addressed image paths without importing domain/assets.
type AssetVault interface {
	ResolveBlobPath(ctx context.Context, sha256 string) (string, error)
}

// DatasetVision reads effective tags, auto-tag scores, watermark masks, safety views, and triggers batch vision scans without importing domain/vision.
type DatasetVision interface {
	ReadEffectiveTags(ctx context.Context, sha256 string) ([]string, error)
	ReadWatermarkRects(ctx context.Context, sha256 string) ([]contract.WatermarkRect, error)
	ResolveSafety(ctx context.Context, sha256 string) (contract.SafetyView, error)
	ReadBatchTrainingMetadata(ctx context.Context, shas []string) (
		tagsBySHA map[string][]string,
		autoScoresBySHA map[string][]contract.AssetTagScore,
		watermarksBySHA map[string][]contract.WatermarkRect,
		safetyBySHA map[string]contract.SafetyView,
		err error,
	)
	AnalyzeBatch(ctx context.Context, shas []string, preferGPU bool) error
	DetectWatermarksBatch(ctx context.Context, shas []string, preferGPU bool) error
}

// ModelCatalog lists available SDXL base checkpoints without importing domain/models.
type ModelCatalog interface {
	ListBaseModels(ctx context.Context) ([]contract.ModelSpec, error)
}

// ColabRunner executes typed remote session probes, chunked archive uploads, and detached training RPCs without importing domain/compute.
type ColabRunner interface {
	ColabSessionState(ctx context.Context, preferredSession string) (contract.RemoteSessionState, error)
	UploadChunked(ctx context.Context, req contract.RemoteChunkUploadRequest, job *work.Job) (contract.RemoteChunkUploadOutput, error)
	LoraReadiness(ctx context.Context, sessionName, projectName, baseModel, driveRoot, loraRoot string) (colab.LoraReadinessResult, error)
	LoraFetchModels(ctx context.Context, sessionName, projectName, driveRoot string, models []any, job *work.Job) (contract.RemoteExecOutput, error)
	LoraTrainStart(ctx context.Context, req colab.LoraTrainStartRequest, job *work.Job) (colab.LoraTrainStartResult, error)
	LoraTrainSync(ctx context.Context, req colab.LoraTrainSyncRequest) (colab.LoraTrainSyncResult, error)
}

// Deps bundles cross-domain consumer ports injected into training.Service.
type Deps struct {
	Assets AssetVault
	Vision DatasetVision
	Models ModelCatalog
	Colab  ColabRunner
}
