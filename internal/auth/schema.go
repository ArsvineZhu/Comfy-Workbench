package auth

import "comfy-workbench/internal/store"

const authDDL = `
CREATE TABLE agent_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    note TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    owner_level INTEGER NOT NULL,
    scope TEXT NOT NULL,
    permissions_json TEXT NOT NULL,
    images TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
);

CREATE TABLE agent_token_resources (
    token_id TEXT NOT NULL REFERENCES agent_tokens(id) ON DELETE CASCADE,
    resource_kind TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    PRIMARY KEY (token_id, resource_kind, resource_id)
);

CREATE INDEX idx_agent_token_resources_ref ON agent_token_resources (resource_kind, resource_id);

CREATE TABLE agent_proposals (
    id TEXT PRIMARY KEY,
    number INTEGER NOT NULL UNIQUE,
    token_id TEXT NOT NULL,
    token_name TEXT NOT NULL,
    op TEXT NOT NULL,
    input_json TEXT NOT NULL,
    resource_kind TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    base_revision TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL,
    snapshot_json TEXT,
    reverted INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
);

CREATE INDEX idx_agent_proposals_status_num ON agent_proposals (status, number DESC);

CREATE TABLE agent_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id TEXT NOT NULL,
    via TEXT NOT NULL,
    op TEXT NOT NULL,
    resource_kind TEXT,
    resource_id TEXT,
    decision TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX idx_agent_audit_log_created ON agent_audit_log (id DESC);
`

func Schema() store.Fragment {
	return store.Fragment{
		Owner: "auth",
		DDL:   authDDL,
		Tables: map[string]store.DataClass{
			"agent_tokens":          store.ClassUser,
			"agent_token_resources": store.ClassUser,
			"agent_proposals":       store.ClassUser,
			"agent_audit_log":       store.ClassUser,
		},
	}
}
