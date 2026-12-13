-- Comfy Workbench v2 unified SQLite schema.
-- Single owner: `workbench-platform::store::StudioStore`.

-- 1. Assets & Vision
CREATE TABLE IF NOT EXISTS assets (
    sha256 TEXT PRIMARY KEY NOT NULL,
    rel_path TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vision_workspace (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_tags (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    category TEXT NOT NULL,
    tag TEXT NOT NULL,
    score REAL NOT NULL,
    PRIMARY KEY (sha256, category, tag)
);

CREATE TABLE IF NOT EXISTS asset_user_tags (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    tag TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('added', 'removed')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (sha256, tag)
);

CREATE TABLE IF NOT EXISTS asset_palettes (
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    is_subject INTEGER NOT NULL,
    coverage REAL NOT NULL,
    average_hex TEXT NOT NULL,
    selected_average_hex TEXT NOT NULL,
    swatches_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (sha256, is_subject)
);

CREATE TABLE IF NOT EXISTS asset_character_colors (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    colors_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_watermark_regions (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    rects_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_watermark_candidates (
    sha256 TEXT PRIMARY KEY NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    candidates_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_nsfw_cache (
    cache_key TEXT PRIMARY KEY NOT NULL,
    mtime_ns INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    is_nsfw INTEGER NOT NULL,
    level TEXT NOT NULL,
    score REAL NOT NULL,
    source TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 2. Workflows & Studio Authoring
CREATE TABLE IF NOT EXISTS studio_collections (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    active_scene_id TEXT NOT NULL,
    workflow_name TEXT,
    scene_count INTEGER NOT NULL DEFAULT 0,
    character_lora TEXT,
    schema_version INTEGER NOT NULL,
    revision TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_collections_updated
    ON studio_collections(updated_at DESC, id);

CREATE TABLE IF NOT EXISTS studio_presets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    revision TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_lint_rules (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 3. Runs & Batches
CREATE TABLE IF NOT EXISTS runs (
    submission_id TEXT PRIMARY KEY NOT NULL,
    instance_kind TEXT NOT NULL,
    instance_name TEXT NOT NULL,
    instance_url TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    state TEXT NOT NULL,
    title TEXT NOT NULL,
    positive TEXT NOT NULL,
    negative TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_created
    ON runs(created_at DESC, submission_id);

CREATE TABLE IF NOT EXISTS run_outputs (
    run_id TEXT NOT NULL REFERENCES runs(submission_id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    node_execution_id TEXT NOT NULL,
    image_type TEXT NOT NULL,
    filename TEXT NOT NULL,
    subfolder TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT 'saved',
    asset_sha256 TEXT REFERENCES assets(sha256) ON DELETE SET NULL,
    instance_url TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (run_id, position)
);
CREATE INDEX IF NOT EXISTS idx_run_outputs_sha
    ON run_outputs(asset_sha256);
CREATE INDEX IF NOT EXISTS idx_run_outputs_file
    ON run_outputs(instance_url, subfolder, filename);

CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('single', 'collection')),
    collection_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    instance_kind TEXT NOT NULL,
    instance_name TEXT NOT NULL,
    instance_url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS batch_workflows (
    batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    workflow_json TEXT NOT NULL,
    PRIMARY KEY (batch_id, name)
);

CREATE TABLE IF NOT EXISTS batch_items (
    id TEXT PRIMARY KEY NOT NULL,
    batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    scene_id TEXT NOT NULL,
    title TEXT NOT NULL,
    workflow_name TEXT NOT NULL,
    request_json TEXT NOT NULL,
    seed INTEGER,
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    armed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_batch_items_order
    ON batch_items(batch_id, position);
CREATE INDEX IF NOT EXISTS idx_batch_items_status
    ON batch_items(status);

-- 4. Durable Jobs & Logs
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    status TEXT NOT NULL,
    origin_principal_id TEXT NOT NULL,
    trace_id TEXT,
    resource_kind TEXT,
    resource_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    progress_json TEXT,
    result_json TEXT,
    error TEXT,
    pending_prompt_json TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status
    ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created
    ON jobs(created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_jobs_trace_id
    ON jobs(trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jobs_batch_id
    ON jobs(json_extract(payload_json, '$.batchId')) WHERE kind = 'studioBatch';
CREATE INDEX IF NOT EXISTS idx_jobs_resource
    ON jobs(resource_kind, resource_id) WHERE resource_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS job_logs (
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    level TEXT NOT NULL,
    message TEXT NOT NULL,
    PRIMARY KEY (job_id, seq)
);

-- 5. LoRA Projects
CREATE TABLE IF NOT EXISTS lora_projects (
    name TEXT PRIMARY KEY NOT NULL,
    preset TEXT NOT NULL,
    base_model TEXT NOT NULL,
    prediction_type TEXT NOT NULL DEFAULT 'eps',
    trigger_word TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lora_project_items (
    project_name TEXT NOT NULL REFERENCES lora_projects(name) ON DELETE CASCADE,
    sha256 TEXT NOT NULL REFERENCES assets(sha256) ON DELETE CASCADE,
    group_folder TEXT NOT NULL,
    caption_override TEXT,
    excluded INTEGER NOT NULL DEFAULT 0,
    mask_rects_json TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project_name, sha256)
);
CREATE INDEX IF NOT EXISTS idx_lora_project_items_sha
    ON lora_project_items(sha256);

-- 6. Settings & Runtime State
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_state (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_model_catalogs (
    kind TEXT NOT NULL,
    target TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (kind, target)
);

-- 7. Agent Security & Audit
CREATE TABLE IF NOT EXISTS agent_tokens (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    capabilities_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_grants (
    id TEXT PRIMARY KEY NOT NULL,
    token_id TEXT NOT NULL REFERENCES agent_tokens(id) ON DELETE CASCADE,
    resource_kind TEXT NOT NULL CHECK (resource_kind IN ('collection', 'scene', 'run', 'asset', 'loraProject')),
    resource_id TEXT NOT NULL,
    access_level TEXT NOT NULL CHECK (access_level IN ('read', 'propose', 'run')),
    media_policy TEXT NOT NULL DEFAULT 'metadataOnly' CHECK (media_policy IN ('metadataOnly', 'safeImagesOnly', 'includeNsfw')),
    created_at TEXT NOT NULL,
    expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_grants_lookup
    ON agent_grants(token_id, resource_kind, resource_id);

CREATE TABLE IF NOT EXISTS agent_proposals (
    id TEXT PRIMARY KEY NOT NULL,
    token_id TEXT NOT NULL REFERENCES agent_tokens(id) ON DELETE CASCADE,
    resource_kind TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    patch_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'discarded')),
    created_at TEXT NOT NULL,
    resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_proposals_status
    ON agent_proposals(status, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id TEXT NOT NULL,
    transport TEXT NOT NULL CHECK (transport IN ('mcp', 'cli', 'http')),
    action TEXT NOT NULL,
    resource_kind TEXT,
    resource_id TEXT,
    decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'redacted')),
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_audit_created
    ON agent_audit_log(created_at DESC);
