package vision

import "comfy-workbench/internal/store"

// Schema returns the 7 SQLite tables owned exclusively by the vision domain.
func Schema() store.Fragment {
	return store.Fragment{
		Owner: "vision",
		DDL: `
CREATE TABLE vision_analyses (
	sha256 TEXT PRIMARY KEY,
	analyzed_at TEXT NOT NULL,
	provider TEXT NOT NULL,
	has_fg_mask INTEGER NOT NULL DEFAULT 0,
	mask_blob_sha256 TEXT NOT NULL DEFAULT ''
);

CREATE TABLE vision_tags (
	sha256 TEXT NOT NULL,
	category TEXT NOT NULL,
	tag TEXT NOT NULL,
	score REAL NOT NULL,
	PRIMARY KEY (sha256, tag)
);

CREATE INDEX idx_vision_tags_tag ON vision_tags(tag);

CREATE TABLE media_nsfw_overrides (
	sha256 TEXT PRIMARY KEY,
	level TEXT NOT NULL CHECK (level IN ('safe', 'questionable', 'explicit')),
	note TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);

CREATE TABLE media_nsfw_cache (
	sha256 TEXT NOT NULL,
	threshold_sig TEXT NOT NULL,
	level TEXT NOT NULL CHECK (level IN ('safe', 'questionable', 'explicit', 'unknown')),
	score REAL NOT NULL,
	source TEXT NOT NULL,
	evaluated_at TEXT NOT NULL,
	PRIMARY KEY (sha256, threshold_sig)
);

CREATE TABLE watermark_detections (
	sha256 TEXT PRIMARY KEY,
	confirmed_json TEXT NOT NULL DEFAULT '[]',
	candidates_json TEXT NOT NULL DEFAULT '[]',
	updated_at TEXT NOT NULL
);

CREATE TABLE character_colors (
	sha256 TEXT NOT NULL,
	position INTEGER NOT NULL,
	role TEXT NOT NULL,
	hex TEXT NOT NULL,
	ratio REAL NOT NULL,
	PRIMARY KEY (sha256, position)
);

CREATE TABLE vision_queue (
	sha256 TEXT PRIMARY KEY,
	reason TEXT NOT NULL,
	status TEXT NOT NULL,
	queued_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX idx_vision_queue_status ON vision_queue(status, queued_at);`,
		Tables: map[string]store.DataClass{
			"vision_analyses":      store.ClassDerived,
			"vision_tags":          store.ClassDerived,
			"media_nsfw_overrides": store.ClassUser,
			"media_nsfw_cache":     store.ClassDerived,
			"watermark_detections": store.ClassUser,
			"character_colors":     store.ClassDerived,
			"vision_queue":         store.ClassWorking,
		},
	}
}
