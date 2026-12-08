use std::error::Error;
use std::fs;
use std::path::PathBuf;

use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::TempDir;
use workbench_cli::import_v1::{run_import_v1, run_import_v1_with_workflows};
use workbench_contracts::Principal;
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::files::blob_path;
use workbench_platform::store::{StoreError, StudioStore};

type TestResult = Result<(), Box<dyn Error>>;

const SHA_C: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const SHA_D: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

fn create_minimal_assets_db(db_path: &std::path::Path) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open(db_path)?;
    conn.execute_batch(
        "CREATE TABLE assets (
            sha256 TEXT PRIMARY KEY NOT NULL,
            source_path TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            mime_type TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    )?;
    Ok(conn)
}

#[test]
fn import_v1_copies_relative_source_path_when_blob_absent() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    fs::create_dir_all(&legacy_dir)?;

    let raw_rel = "lora_projects/style_beta/01_raw/char_a/sample.png";
    let raw_file = legacy_dir
        .join("lora_projects")
        .join("style_beta")
        .join("01_raw")
        .join("char_a")
        .join("sample.png");
    if let Some(parent) = raw_file.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&raw_file, b"synthetic-lora-raw-png")?;

    let conn = create_minimal_assets_db(&legacy_dir.join("studio.sqlite3"))?;
    let ts = "2026-01-01T00:00:00Z";
    conn.execute(
        "INSERT INTO assets VALUES (?1, ?2, 512, 768, 'image/png', 22, ?3, ?3)",
        params![SHA_C, raw_rel, ts],
    )?;
    drop(conn);

    let dry = run_import_v1(&legacy_dir, &target_dir, true)?;
    assert_eq!(dry.assets, 1);
    assert_eq!(dry.blobs_copied, 1);
    assert_eq!(dry.missing_asset_blobs, 0);
    assert!(dry.warnings.is_empty());
    assert!(!target_dir.exists());

    let report = run_import_v1(&legacy_dir, &target_dir, false)?;
    assert_eq!(report.assets, 1);
    assert_eq!(report.blobs_copied, 1);
    assert_eq!(report.missing_asset_blobs, 0);
    assert!(report.warnings.is_empty());
    let dest = blob_path(&target_dir, SHA_C)?;
    assert_eq!(fs::read(&dest)?, b"synthetic-lora-raw-png");
    Ok(())
}

#[test]
fn import_v1_reports_missing_asset_count_without_leaking_paths() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    fs::create_dir_all(&legacy_dir)?;

    let missing_rel = "lora_projects/style_beta/01_raw/secret_filename_marker.png";
    let conn = create_minimal_assets_db(&legacy_dir.join("studio.sqlite3"))?;
    let ts = "2026-01-01T00:00:00Z";
    conn.execute(
        "INSERT INTO assets VALUES (?1, ?2, 512, 512, 'image/png', 10, ?3, ?3)",
        params![SHA_D, missing_rel, ts],
    )?;
    drop(conn);

    let report = run_import_v1(&legacy_dir, &target_dir, false)?;
    assert_eq!(report.assets, 1);
    assert_eq!(report.blobs_copied, 0);
    assert_eq!(report.missing_asset_blobs, 1);
    assert_eq!(report.warnings.len(), 1);
    assert!(report.warnings[0].contains("1 asset(s) had no image file on disk"));
    assert!(!report.warnings[0].contains("secret_filename_marker"));
    Ok(())
}

#[test]
fn import_v1_converts_multiline_project_toml_and_quick_tag_groups_to_camel_case() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    let proj_dir = legacy_dir.join("lora_projects").join("style_gamma");
    fs::create_dir_all(&proj_dir)?;
    fs::write(
        proj_dir.join("project.toml"),
        r#"
preset = "locon"
base_model = "waiIllustriousSDXL_v170.safetensors"
prediction_type = "vpred"
trigger_word = "style_gamma"
target_steps = 2400
general_threshold = 0.28
unet_lr = 0.0001
extra_blacklist = [
  "tag_one",
  "tag_two",
]
keep_tags = [
  "keep_me",
]

[[quick_tag_groups]]
name = "lighting"
tags = ["soft lighting", "rim light"]
"#,
    )?;

    let report = run_import_v1(&legacy_dir, &target_dir, false)?;
    assert_eq!(report.lora_projects, 1);

    let store = StudioStore::open(target_dir.join("studio.sqlite3"))?;
    store.with_read(|conn| {
        let cfg_raw: String = conn.query_row(
            "SELECT config_json FROM lora_projects WHERE name = 'style_gamma'",
            [],
            |r| r.get(0),
        )?;
        let val: Value = serde_json::from_str(&cfg_raw)
            .map_err(|err| StoreError::InvalidData(err.to_string()))?;
        assert_eq!(val["targetSteps"], 2400);
        assert_eq!(val["generalThreshold"], 0.28);
        assert_eq!(val["unetLr"], 0.0001);
        assert_eq!(val["extraBlacklist"][1], "tag_two");
        assert_eq!(val["keepTags"][0], "keep_me");
        assert_eq!(val["quickTagGroups"][0]["name"], "lighting");
        assert_eq!(val["quickTagGroups"][0]["tags"][1], "rim light");
        assert!(val.get("base_model").is_none());
        assert!(val.get("prediction_type").is_none());
        Ok::<_, StoreError>(())
    })?;
    Ok(())
}

#[test]
fn import_v1_links_local_sha256_run_outputs_and_normalizes_nsfw_cache_keys() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    fs::create_dir_all(&legacy_dir)?;

    let blob = legacy_dir
        .join("assets")
        .join("blobs")
        .join(format!("{SHA_C}.png"));
    if let Some(parent) = blob.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&blob, b"synthetic-run-output-png")?;

    let conn = create_minimal_assets_db(&legacy_dir.join("studio.sqlite3"))?;
    conn.execute_batch(
        "CREATE TABLE media_nsfw_cache (
            cache_key TEXT PRIMARY KEY NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            is_nsfw INTEGER NOT NULL,
            level TEXT NOT NULL,
            score REAL NOT NULL,
            source TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE archived_runs (
            submission_id TEXT PRIMARY KEY,
            instance_kind TEXT NOT NULL,
            instance_name TEXT NOT NULL,
            workflow_id TEXT NOT NULL,
            state TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            title TEXT NOT NULL,
            positive TEXT NOT NULL,
            negative TEXT NOT NULL,
            documents_json TEXT NOT NULL,
            outputs_json TEXT NOT NULL,
            raw_json TEXT NOT NULL,
            params_json TEXT NOT NULL DEFAULT '{}'
        );",
    )?;
    let ts = "2026-01-01T00:00:00Z";
    conn.execute(
        "INSERT INTO assets VALUES (?1, ?2, 512, 768, 'image/png', 24, ?3, ?3)",
        params![SHA_C, format!("assets/blobs/{SHA_C}.png"), ts],
    )?;
    conn.execute(
        "INSERT INTO media_nsfw_cache VALUES (?1, 1, 24, 1, 'explicit', 0.92, 'pixai_tags', ?2)",
        params![format!("asset:{SHA_C}"), ts],
    )?;
    let outputs_json = format!(
        r#"[{{"nodeExecutionId":9,"type":"output","filename":"final.png","subfolder":"","localSha256":"{SHA_C}"}},{{"nodeExecutionId":"3","type":"temp","filename":"preview.png","subfolder":"","localSha256":"{SHA_C}"}}]"#
    );
    conn.execute(
        "INSERT INTO archived_runs VALUES ('run-legacy', 'local', 'Local ComfyUI', 'NoobAI-VPred-V1', 'succeeded', ?1, ?1, 'Run Legacy', '1girl', 'lowres', '{}', ?2, '{}', '{}')",
        params![ts, outputs_json],
    )?;
    drop(conn);

    let report = run_import_v1(&legacy_dir, &target_dir, false)?;
    assert_eq!(report.run_outputs, 2);
    assert_eq!(report.run_outputs_linked, 2);
    assert_eq!(report.media_nsfw_cache, 1);

    let services = AppServices::boot(CoreBootstrapConfig {
        data_dir: target_dir.clone(),
        repo_root: Some(target_dir),
        ..Default::default()
    })?;
    let verdict = services.assets.nsfw_verdict(SHA_C)?;
    assert!(
        verdict
            .as_ref()
            .is_some_and(|v| v.is_nsfw && v.source == "pixai_tags")
    );

    let run = services
        .generation
        .get_run(&Principal::Owner, "run-legacy")?;
    assert_eq!(run.outputs.len(), 2);
    assert_eq!(run.outputs[0].stage, "saved");
    assert_eq!(run.outputs[0].asset_sha256.as_deref(), Some(SHA_C));
    assert!(run.outputs[0].media_url.is_some());
    assert_eq!(run.outputs[1].stage, "preview");
    assert_eq!(run.outputs[1].asset_sha256.as_deref(), Some(SHA_C));
    Ok(())
}

#[test]
fn import_v1_normalizes_swatches_llm_key_workflow_stages_and_batches() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    fs::create_dir_all(legacy_dir.join("assets").join("blobs"))?;
    fs::write(
        legacy_dir
            .join("assets")
            .join("blobs")
            .join(format!("{SHA_C}.png")),
        b"png-bytes",
    )?;
    let conn = create_minimal_assets_db(&legacy_dir.join("studio.sqlite3"))?;
    conn.execute_batch(
        "CREATE TABLE asset_palettes (sha256 TEXT PRIMARY KEY, is_subject INTEGER, coverage REAL, average_hex TEXT, selected_average_hex TEXT, swatches TEXT, updated_at TEXT);
         CREATE TABLE studio_kv (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT);
         CREATE TABLE archived_runs (submission_id TEXT PRIMARY KEY, instance_kind TEXT, instance_name TEXT, workflow_id TEXT, state TEXT, created_at TEXT, updated_at TEXT, title TEXT, positive TEXT, negative TEXT, documents_json TEXT, outputs_json TEXT, raw_json TEXT, params_json TEXT DEFAULT '{}');
         CREATE TABLE studio_batches (id TEXT PRIMARY KEY, collection_id TEXT, title TEXT, instance_kind TEXT, instance_name TEXT, instance_url TEXT, created_at TEXT, updated_at TEXT);
         CREATE TABLE studio_batch_items (id TEXT PRIMARY KEY, batch_id TEXT, position INTEGER, scene_id TEXT, title TEXT, workflow_name TEXT, request_json TEXT, seed INTEGER, status TEXT, error TEXT, expected_json TEXT, archived INTEGER, attempts INTEGER, next_at REAL, missing_since REAL, armed INTEGER, cancel_requested INTEGER);",
    )?;
    let ts = "2026-01-01T00:00:00Z";
    let upper_c = SHA_C.to_ascii_uppercase();
    conn.execute(
        "INSERT INTO assets VALUES (?1, ?2, 768, 1368, 'image/png', 9, ?3, ?3)",
        params![upper_c, format!("assets/blobs/{SHA_C}.png"), ts],
    )?;
    conn.execute(
        "INSERT INTO asset_palettes VALUES (?1, 1, 0.9, '#112233', '#112233', ?2, ?3)",
        params![upper_c, r##"[["#112233", 17, 34, 51, 0.75]]"##, ts],
    )?;
    conn.execute(
        "INSERT INTO studio_kv VALUES ('llm_settings', ?1, ?2)",
        params![
            json!({"baseUrl": "https://api.example.com", "apiKey": "sk-secret"}).to_string(),
            ts
        ],
    )?;
    let outputs_json = json!([
        {"nodeId": "77", "type": "output", "filename": "final.png", "subfolder": "", "stage": "saved", "sha256": upper_c},
        {"nodeExecutionId": "24", "type": "temp", "filename": "pose.png", "subfolder": "", "stage": "", "localSha256": SHA_C}
    ]).to_string();
    conn.execute(
        "INSERT INTO archived_runs VALUES ('run-1', 'local', 'Local', 'CunnyLite-EX-V1', 'completed', ?1, ?1, 'Title', '1girl', '', '{}', ?2, '{}', '{}')",
        params![ts, outputs_json],
    )?;
    conn.execute(
        "INSERT INTO studio_batches VALUES ('batch-s', 'col-123', 'Single', 'local', 'Local', 'http://127.0.0.1:8188', ?1, ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO studio_batch_items VALUES ('batch-s', 'batch-s', 0, '', 'Single', 'CunnyLite-EX-V1', '{}', 1, 'running', '', NULL, 0, 0, 0.0, NULL, 1, 0)",
        [],
    )?;
    drop(conn);

    let workflows_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("workflows");
    let report =
        run_import_v1_with_workflows(&legacy_dir, &target_dir, Some(&workflows_dir), false)?;
    assert_eq!(report.redacted_secret_fields, vec!["llm_settings.apiKey"]);

    let services = AppServices::boot(CoreBootstrapConfig {
        data_dir: target_dir.clone(),
        repo_root: Some(target_dir.clone()),
        ..Default::default()
    })?;
    let detail = services.assets.get_detail(&Principal::Owner, SHA_C)?;
    let palette = detail
        .palettes
        .first()
        .ok_or("expected normalized palette swatches")?;
    assert_eq!(palette.swatches[0].hex, "#112233");
    assert_eq!(palette.swatches[0].r, 17);

    let run = services.generation.get_run(&Principal::Owner, "run-1")?;
    assert_eq!(run.summary.state, "succeeded");
    assert_eq!(run.outputs[0].stage, "final");
    assert_eq!(run.outputs[1].stage, "pose");

    let batch = services
        .generation
        .get_batch(&Principal::Owner, "batch-s")?;
    assert_eq!(batch.kind, "single");
    assert_eq!(batch.items[0].status, "cancelled");
    assert!(!batch.items[0].error.is_empty());

    let store = StudioStore::open(target_dir.join("studio.sqlite3"))?;
    store.with_read(|c| {
        let llm_json: String = c.query_row(
            "SELECT value_json FROM runtime_state WHERE key = 'studio_llm_settings'",
            [],
            |r| r.get(0),
        )?;
        assert!(!llm_json.contains("apiKey"));
        Ok::<_, StoreError>(())
    })?;
    Ok(())
}

#[test]
fn import_v1_exclude_txt_matches_exact_relative_path_without_group_collision() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    let raw_dir = legacy_dir
        .join("lora_projects")
        .join("style_excl")
        .join("01_raw")
        .join("outfit_a");
    let reports_dir = legacy_dir
        .join("lora_projects")
        .join("style_excl")
        .join("03_reports");
    fs::create_dir_all(&raw_dir)?;
    fs::create_dir_all(&reports_dir)?;
    fs::write(raw_dir.join("dup.png"), b"dup-bytes")?;
    fs::write(raw_dir.join("keep.png"), b"keep-bytes")?;
    fs::write(reports_dir.join("exclude.txt"), "outfit_a/dup.png\n")?;

    let dup_sha = workbench_platform::files::sha256_bytes(b"dup-bytes");
    let keep_sha = workbench_platform::files::sha256_bytes(b"keep-bytes");
    let conn = create_minimal_assets_db(&legacy_dir.join("studio.sqlite3"))?;
    conn.execute_batch(
        "CREATE TABLE lora_projects (name TEXT PRIMARY KEY, preset TEXT, base_model TEXT, trigger_word TEXT, created_at TEXT, updated_at TEXT);
         CREATE TABLE lora_project_items (project_name TEXT, sha256 TEXT, group_folder TEXT, caption_override TEXT, excluded INTEGER, updated_at TEXT);",
    )?;
    let ts = "2026-01-01T00:00:00Z";
    conn.execute(
        "INSERT INTO assets VALUES (?1, 'lora_projects/style_excl/01_raw/outfit_a/dup.png', 512, 512, 'image/png', 9, ?2, ?2)",
        params![dup_sha, ts],
    )?;
    conn.execute(
        "INSERT INTO assets VALUES (?1, 'lora_projects/style_excl/01_raw/outfit_a/keep.png', 512, 512, 'image/png', 10, ?2, ?2)",
        params![keep_sha, ts],
    )?;
    conn.execute(
        "INSERT INTO lora_projects VALUES ('style_excl', 'locon', 'base.safetensors', 'style_excl', ?1, ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO lora_project_items VALUES ('style_excl', ?1, 'outfit_a', NULL, 0, ?2)",
        params![dup_sha, ts],
    )?;
    conn.execute(
        "INSERT INTO lora_project_items VALUES ('style_excl', ?1, 'outfit_a', NULL, 0, ?2)",
        params![keep_sha, ts],
    )?;
    drop(conn);

    let report = run_import_v1(&legacy_dir, &target_dir, false)?;
    assert_eq!(report.lora_exclusions_merged, 1);

    let store = StudioStore::open(target_dir.join("studio.sqlite3"))?;
    store.with_read(|c| {
        let dup_excl: i64 = c.query_row(
            "SELECT excluded FROM lora_project_items WHERE project_name = 'style_excl' AND sha256 = ?1",
            params![dup_sha],
            |r| r.get(0),
        )?;
        let keep_excl: i64 = c.query_row(
            "SELECT excluded FROM lora_project_items WHERE project_name = 'style_excl' AND sha256 = ?1",
            params![keep_sha],
            |r| r.get(0),
        )?;
        assert_eq!(dup_excl, 1);
        assert_eq!(keep_excl, 0);
        Ok::<_, StoreError>(())
    })?;
    Ok(())
}
