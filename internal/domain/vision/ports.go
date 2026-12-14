package vision

import (
	"context"

	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/work"
)

// AssetReader resolves content-addressed blob paths and synchronizes derived tags/palettes without importing domain/assets.
type AssetReader interface {
	ResolveBlobPath(ctx context.Context, sha256 string) (string, error)
	ReadUserTags(ctx context.Context, sha256 string) ([]contract.AssetUserTag, error)
	ReadTags(ctx context.Context, sha256 string) (contract.AssetTagsView, error)
	SyncAutoTags(ctx context.Context, sha256 string, tags []contract.AssetTagScore) error
	SyncPalettes(ctx context.Context, sha256 string, palettes []contract.AssetPalette) error
}

// ModelLocator resolves local vision ONNX model files and intrinsic tensor dimensions without importing domain/models.
type ModelLocator interface {
	ResolveVisionModel(ctx context.Context, key string) (spec contract.VisionModelSpec, localPath string, err error)
}

// CloudVisionRunner executes batch vision tagging on a remote Colab session without importing domain/compute.
type CloudVisionRunner interface {
	RunCloudVisionBatch(ctx context.Context, req contract.CloudVisionBatchRequest, job *work.Job) (contract.CloudVisionBatchOutput, error)
}

// Deps bundles optional cross-domain consumer ports for vision.Service.
type Deps struct {
	Assets AssetReader
	Models ModelLocator
	Cloud  CloudVisionRunner
}
