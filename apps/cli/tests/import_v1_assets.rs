use std::error::Error;
use std::fs;

use rusqlite::{Connection, params};
use serde_json::Value;
use tempfile::TempDir;
use workbench_cli::import_v1::run_import_v1;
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
