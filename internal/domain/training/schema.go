package training

import "comfy-workbench/internal/store"

// Schema returns the user-authored SQLite tables owned exclusively by the training domain.
func Schema() store.Fragment {
	return store.Fragment{
		Owner: "training",
		DDL: `
CREATE TABLE lora_projects (
	name TEXT PRIMARY KEY,
	preset TEXT NOT NULL CHECK (preset IN ('lora', 'locon')),
	base_model TEXT NOT NULL,
	prediction_type TEXT NOT NULL CHECK (prediction_type IN ('eps', 'vpred')),
	trigger_word TEXT NOT NULL DEFAULT '',
	revision TEXT NOT NULL,
	config_json TEXT NOT NULL DEFAULT '{}',
	calibration_override_json TEXT NOT NULL DEFAULT '{}',
	remote_state_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE lora_project_items (
	project_name TEXT NOT NULL REFERENCES lora_projects(name) ON DELETE CASCADE,
	sha256 TEXT NOT NULL,
	group_folder TEXT NOT NULL DEFAULT 'default',
	caption_override TEXT NOT NULL DEFAULT '',
	excluded INTEGER NOT NULL DEFAULT 0,
	mask_rects_json TEXT NOT NULL DEFAULT '[]',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (project_name, sha256)
);

CREATE INDEX idx_lora_project_items_sha ON lora_project_items(sha256);`,
		Tables: map[string]store.DataClass{
			"lora_projects":      store.ClassUser,
			"lora_project_items": store.ClassUser,
		},
	}
}
