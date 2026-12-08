use std::error::Error;
use std::fs;

use rusqlite::{Connection, params};
use serde_json::Value;
use tempfile::TempDir;
use workbench_cli::import_v1::run_import_v1;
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
