package compute

import "comfy-workbench/internal/store"

// Schema returns the working-state SQLite table owned exclusively by the compute domain.
func Schema() store.Fragment {
	return store.Fragment{
		Owner: "compute",
		DDL: `
CREATE TABLE compute_instances (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('local', 'colab', 'external')),
	name TEXT NOT NULL,
	base_url TEXT NOT NULL DEFAULT '',
	active INTEGER NOT NULL DEFAULT 0,
	stage_profile TEXT NOT NULL DEFAULT '',
	session_name TEXT NOT NULL DEFAULT '',
	tunnel_port INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL
);`,
		Tables: map[string]store.DataClass{"compute_instances": store.ClassWorking},
	}
}
