package work

import "comfy-workbench/internal/store"

const workDDL = `
CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    domain TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    caller_id TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    resource_kind TEXT,
    resource_id TEXT,
    payload_json TEXT NOT NULL,
    progress_json TEXT,
    result_json TEXT,
    error_json TEXT,
    pending_prompt_json TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX idx_jobs_status_created ON jobs (status, created_at);

CREATE TABLE job_outputs (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    stream TEXT NOT NULL,
    line TEXT NOT NULL,
    PRIMARY KEY (job_id, seq)
);
`

func Schema() store.Fragment {
	return store.Fragment{
		Owner: "work",
		DDL:   workDDL,
		Tables: map[string]store.DataClass{
			"jobs":        store.ClassWorking,
			"job_outputs": store.ClassUser,
		},
	}
}
