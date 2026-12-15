package assets

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/store"
	"context"
)

const assetsDDL = `
CREATE TABLE assets (
	sha256 TEXT PRIMARY KEY,
	width INTEGER NOT NULL,
	height INTEGER NOT NULL,
	mime_type TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	origin_kind TEXT NOT NULL,
	source_name TEXT NOT NULL,
	prompt_meta_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_assets_created_at ON assets (created_at DESC);
CREATE INDEX idx_assets_origin_kind ON assets (origin_kind);

CREATE TABLE asset_tags (
	sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
	source TEXT NOT NULL CHECK (source IN ('auto', 'user')),
	category TEXT NOT NULL,
	tag TEXT NOT NULL,
	score REAL NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('auto', 'added', 'removed')),
	PRIMARY KEY (sha256, source, tag)
);
CREATE INDEX idx_asset_tags_tag ON asset_tags (tag);

CREATE TABLE asset_palettes (
	sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
	is_subject INTEGER NOT NULL,
	coverage REAL NOT NULL,
	average_hex TEXT NOT NULL,
	selected_average_hex TEXT NOT NULL,
	swatches_json TEXT NOT NULL,
	PRIMARY KEY (sha256, is_subject)
);
`

// SafetyEvaluator provides narrow cross-domain content safety evaluation without sibling imports.
type SafetyEvaluator interface {
	EvaluateAssetSafety(ctx context.Context, sha256 string) (contract.SafetyView, error)
	EvaluateAssetsSafety(ctx context.Context, shas []string) (map[string]contract.SafetyView, error)
	MediaPolicyBlocked(ctx context.Context, sha256 string) (bool, contract.SafetyView, error)
	EnqueueSafetyScan(ctx context.Context, sha256, reason string) error
}

// VisionEnricher reads derived vision watermarks, character colors, subject masks, NSFW tag classifications, and purges vision artifacts without sibling imports.
type VisionEnricher interface {
	ReadAssetVisionMetadata(ctx context.Context, sha256 string) (colors []contract.CharacterColor, confirmed, candidates []contract.WatermarkRect, hasMask bool, err error)
	IsNSFWTag(tag string) bool
	PurgeAssetArtifacts(ctx context.Context, shas []string) error
}

// Options configures paths and optional vision enrichment for the content-addressed assets domain service.
type Options struct {
	DataDir   string
	ComfyRoot string
	Vision    VisionEnricher
}

// Schema returns the relational DDL fragment owned by the assets domain.
func Schema() store.Fragment {
	return store.Fragment{
		Owner: "assets",
		DDL:   assetsDDL,
		Tables: map[string]store.DataClass{
			"assets":         store.ClassUser,
			"asset_tags":     store.ClassUser,
			"asset_palettes": store.ClassDerived,
		},
	}
}

// Schema returns the relational DDL fragment owned by this service.
func (s *Service) Schema() store.Fragment {
	return Schema()
}
