use std::error::Error;
use std::fs;
use std::path::Path;

use rusqlite::{Connection, params};
use tempfile::TempDir;
use workbench_cli::import_v1::{format_report_human, run_import_v1};
use workbench_platform::files::{blob_path, mask_path};
use workbench_platform::store::{StoreError, StudioStore};

type TestResult = Result<(), Box<dyn Error>>;

const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SECRET_KEY: &str = "sk-synthetic-v1-secret-must-never-migrate-999";

const V1_SCHEMA: &str = r"
        CREATE TABLE assets (
            sha256 TEXT PRIMARY KEY NOT NULL,
            source_path TEXT NOT NULL,
            width INTEGER NOT NULL,
            height INTEGER NOT NULL,
            mime_type TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE vision_workspace (
            sha256 TEXT PRIMARY KEY NOT NULL,
            added_at TEXT NOT NULL
        );
        CREATE TABLE asset_tags (
            sha256 TEXT NOT NULL,
            category TEXT NOT NULL,
            tag TEXT NOT NULL,
            score REAL NOT NULL,
            PRIMARY KEY (sha256, category, tag)
        );
        CREATE TABLE asset_palettes (
            sha256 TEXT NOT NULL,
            is_subject INTEGER NOT NULL,
            coverage REAL NOT NULL,
            average_hex TEXT NOT NULL,
            selected_average_hex TEXT NOT NULL,
            swatches TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (sha256, is_subject)
        );
        CREATE TABLE asset_character_colors (
            sha256 TEXT PRIMARY KEY NOT NULL,
            colors_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE asset_watermark_regions (
            sha256 TEXT PRIMARY KEY NOT NULL,
            rects_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE asset_watermark_candidates (
            sha256 TEXT PRIMARY KEY NOT NULL,
            candidates_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE media_nsfw_cache (
            cache_key TEXT PRIMARY KEY NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            is_nsfw INTEGER NOT NULL,
            level TEXT NOT NULL,
            score REAL NOT NULL,
            source TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE studio_collections (
            id TEXT PRIMARY KEY NOT NULL,
            title TEXT NOT NULL,
            active_scene_id TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            revision TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE studio_presets (
            id TEXT PRIMARY KEY NOT NULL,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            revision TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE studio_kv (
            key TEXT PRIMARY KEY NOT NULL,
            value_json TEXT NOT NULL,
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
        );
        CREATE TABLE studio_batches (
            id TEXT PRIMARY KEY,
            collection_id TEXT NOT NULL,
            title TEXT NOT NULL,
            instance_kind TEXT NOT NULL,
            instance_name TEXT NOT NULL,
            instance_url TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE studio_batch_workflows (
            batch_id TEXT NOT NULL,
            name TEXT NOT NULL,
            workflow_json TEXT NOT NULL,
            PRIMARY KEY (batch_id, name)
        );
        CREATE TABLE studio_batch_items (
            id TEXT PRIMARY KEY,
            batch_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            scene_id TEXT NOT NULL,
            title TEXT NOT NULL,
            workflow_name TEXT NOT NULL,
            request_json TEXT NOT NULL,
            seed INTEGER,
            status TEXT NOT NULL DEFAULT 'queued',
            error TEXT NOT NULL DEFAULT '',
            expected_json TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_at REAL NOT NULL DEFAULT 0,
            missing_since REAL,
            armed INTEGER NOT NULL DEFAULT 0,
            cancel_requested INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE lora_projects (
            name TEXT PRIMARY KEY NOT NULL,
            preset TEXT NOT NULL,
            base_model TEXT NOT NULL,
            trigger_word TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE lora_project_items (
            project_name TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            group_folder TEXT NOT NULL,
            caption_override TEXT,
            excluded INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (project_name, sha256)
        );
        ";

fn build_synthetic_v1_dir(root: &Path) -> TestResult {
    seed_v1_db(&root.join("studio.sqlite3"))?;
    seed_v1_files(root)?;
    Ok(())
}

fn seed_v1_db(db_path: &Path) -> TestResult {
    let conn = Connection::open(db_path)?;
    conn.execute_batch(V1_SCHEMA)?;

    let ts = "2026-01-01T00:00:00Z";
    conn.execute(
        "INSERT INTO assets VALUES (?1, 'C:\\legacy\\a.png', 512, 768, 'image/png', 100, ?2, ?2)",
        params![SHA_A, ts],
    )?;
    conn.execute(
        "INSERT INTO assets VALUES (?1, 'C:\\legacy\\b.png', 512, 512, 'image/png', 90, ?2, ?2)",
        params![SHA_B, ts],
    )?;
    conn.execute(
        "INSERT INTO asset_tags VALUES (?1, 'general', '1girl', 0.95)",
        params![SHA_A],
    )?;
    conn.execute(
        "INSERT INTO asset_palettes VALUES (?1, 1, 0.45, '#112233', '#112233', '[]', ?2)",
        params![SHA_A, ts],
    )?;
    conn.execute(
        "INSERT INTO studio_collections VALUES ('col-1', 'Portrait Set', 'sc-1', 1, 'rev-1', ?1, ?2, ?2)",
        params![
            r#"{"workflowName":"NoobAI-VPred-V1","scenes":[{"id":"sc-1"},{"id":"sc-2"}],"workflowParams":{"112:character_lora":"hero_v1.safetensors"}}"#,
            ts
        ],
    )?;
    conn.execute(
        "INSERT INTO studio_presets VALUES ('pre-1', 'Default Base', 'base', 'rev-1', '{}', ?1, ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO studio_kv VALUES ('llm_settings', ?1, ?2)",
        params![
            format!(r#"{{"baseUrl":"https://api.example.com","model":"gpt-test","apiKey":"{SECRET_KEY}"}}"#),
            ts
        ],
    )?;
    conn.execute(
        "INSERT INTO studio_kv VALUES ('lint_rules', '{\"rules\":[]}', ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO studio_kv VALUES ('remote_model_catalog:local:http://127.0.0.1:8188', '{\"checkpoints\":[]}', ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO archived_runs VALUES ('run-1', 'local', 'Local ComfyUI', 'NoobAI-VPred-V1', 'completed', ?1, ?1, 'Test Run', '1girl', 'lowres', '{}', ?2, ?3, '{}')",
        params![
            ts,
            format!(r#"[{{"nodeExecutionId":"9","type":"output","filename":"out_001.png","subfolder":"sub","stage":"saved","assetSha256":"{SHA_A}"}}]"#),
            r#"{"instanceUrl":"http://127.0.0.1:8188"}"#
        ],
    )?;
    conn.execute(
        "INSERT INTO studio_batches VALUES ('bat-1', 'col-1', 'Batch 1', 'local', 'Local ComfyUI', 'http://127.0.0.1:8188', ?1, ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO studio_batch_workflows VALUES ('bat-1', 'NoobAI-VPred-V1', '{}')",
        [],
    )?;
    conn.execute(
        "INSERT INTO studio_batch_items VALUES ('item-1', 'bat-1', 0, 'sc-1', 'Scene 1', 'NoobAI-VPred-V1', '{}', 42, 'completed', '', NULL, 1, 1, 1.5, NULL, 1, 0)",
        [],
    )?;
    conn.execute(
        "INSERT INTO lora_projects VALUES ('style_alpha', 'locon', 'waiIllustriousSDXL_v170.safetensors', 'style_alpha', ?1, ?1)",
        params![ts],
    )?;
    conn.execute(
        "INSERT INTO lora_project_items VALUES ('style_alpha', ?1, 'char_a', NULL, 0, ?2)",
        params![SHA_A, ts],
    )?;
    conn.execute(
        "INSERT INTO lora_project_items VALUES ('style_alpha', ?1, 'char_b', NULL, 0, ?2)",
        params![SHA_B, ts],
    )?;
    Ok(())
}

fn seed_v1_files(root: &Path) -> TestResult {
    // Asset blobs and masks on disk.
    let blob_a = root
        .join("assets")
        .join("blobs")
        .join(&SHA_A[..2])
        .join(SHA_A);
    if let Some(parent) = blob_a.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&blob_a, b"synthetic-blob-a")?;
    // Flat extension-suffixed v1 blob (<sha256>.png).
    let blob_b = root
        .join("assets")
        .join("blobs")
        .join(format!("{SHA_B}.png"));
    fs::write(&blob_b, b"synthetic-blob-b")?;
    let mask_a = root
        .join("assets")
        .join("masks")
        .join(format!("{SHA_A}.png"));
    if let Some(parent) = mask_a.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&mask_a, b"synthetic-mask-a")?;

    // Vision model weights + transient download file + auxiliary dirs.
    let u2net_dir = root.join("models").join("u2net");
    fs::create_dir_all(&u2net_dir)?;
    fs::write(u2net_dir.join("u2net.onnx"), b"synthetic-onnx")?;
    fs::write(u2net_dir.join("u2net.onnx.part"), b"transient-part")?;
    fs::create_dir_all(root.join("tags"))?;
    fs::write(
        root.join("tags").join("custom_whitelist.csv"),
        "tag,zh\nsynthetic_tag,测试\n",
    )?;
    fs::create_dir_all(root.join("color_profiles"))?;
    fs::write(root.join("color_profiles").join("studio_lab.json"), "{}")?;

    // Portable settings.json on disk.
    fs::write(
        root.join("settings.json"),
        r#"{"theme":"dark","language":"zh-CN","unexpectedSecretToken":"should-not-copy"}"#,
    )?;

    // Disk LoRA project files (project.toml + exclude.txt + watermark_masks.json).
    let reports_dir = root
        .join("lora_projects")
        .join("style_alpha")
        .join("03_reports");
    fs::create_dir_all(&reports_dir)?;
    fs::write(
        root.join("lora_projects")
            .join("style_alpha")
            .join("project.toml"),
        "preset = \"locon\"\nprediction_type = \"vpred\"\ntarget_steps = 2400\n",
    )?;
    fs::write(
        reports_dir.join("exclude.txt"),
        format!("# exclude list\n{SHA_B}\n"),
    )?;
    fs::write(
        reports_dir.join("watermark_masks.json"),
        format!(
            r#"{{"version":1,"masks":{{"{SHA_A}":[{{"x":0.8,"y":0.85,"w":0.18,"h":0.12}}]}}}}"#
        ),
    )?;
    Ok(())
}

#[test]
fn import_v1_dry_run_and_full_conversion_strip_secrets_and_normalize_schema() -> TestResult {
    let tmp = TempDir::new()?;
    let legacy_dir = tmp.path().join("legacy");
    let target_dir = tmp.path().join("v2_target");
    fs::create_dir_all(&legacy_dir)?;
    build_synthetic_v1_dir(&legacy_dir)?;

    // 1. Dry run produces complete counts and writes ZERO files to target_dir.
    let dry = run_import_v1(&legacy_dir, &target_dir, true)?;
    assert!(dry.dry_run);
    assert!(!target_dir.exists(), "dry-run must not create target_dir");
    assert_eq!(dry.assets, 2);
    assert_eq!(dry.blobs_copied, 2);
    assert_eq!(dry.masks_copied, 1);
    assert_eq!(dry.vision_model_files_copied, 1);
    assert_eq!(dry.auxiliary_files_copied, 2);
    assert_eq!(dry.collections, 1);
    assert_eq!(dry.runs, 1);
    assert_eq!(dry.run_outputs, 1);
    assert_eq!(dry.settings, 2);
    assert!(
        dry.redacted_secret_fields
            .contains(&"llm_settings.apiKey".to_owned())
    );
    let dry_text = format_report_human(&dry);
    assert!(
        !dry_text.contains(SECRET_KEY),
        "report must never print secret value"
    );

    // 2. Full import populates v2 StudioStore, copies blobs/masks, and strips secrets.
    let report = run_import_v1(&legacy_dir, &target_dir, false)?;
    assert!(!report.dry_run);
    assert_eq!(report.assets, 2);
    assert_eq!(report.blobs_copied, 2);
    assert_eq!(report.masks_copied, 1);
    assert_eq!(report.vision_model_files_copied, 1);
    assert_eq!(report.auxiliary_files_copied, 2);
    assert_eq!(report.run_outputs, 1);
    assert_eq!(report.lora_masks_merged, 1);
    assert_eq!(report.lora_exclusions_merged, 1);
    verify_imported_files(&target_dir)?;
    verify_imported_db(&target_dir)?;
    Ok(())
}

fn verify_imported_files(target_dir: &Path) -> TestResult {
    assert!(blob_path(target_dir, SHA_A)?.is_file());
    assert!(blob_path(target_dir, SHA_B)?.is_file());
    assert!(mask_path(target_dir, SHA_A)?.is_file());
    assert!(
        target_dir
            .join("vision_models")
            .join("u2net")
            .join("u2net.onnx")
            .is_file()
    );
    assert!(
        !target_dir
            .join("vision_models")
            .join("u2net")
            .join("u2net.onnx.part")
            .exists()
    );
    assert!(
        target_dir
            .join("tags")
            .join("custom_whitelist.csv")
            .is_file()
    );
    assert!(
        target_dir
            .join("color_profiles")
            .join("studio_lab.json")
            .is_file()
    );
    Ok(())
}

fn verify_imported_db(target_dir: &Path) -> TestResult {
    let store = StudioStore::open(target_dir.join("studio.sqlite3"))?;
    store.with_read(|conn| {
        // Verify llm_settings apiKey was stripped and stored under canonical key.
        let llm_json: String = conn.query_row(
            "SELECT value_json FROM runtime_state WHERE key = 'studio_llm_settings'",
            [],
            |r| r.get(0),
        )?;
        assert!(!llm_json.contains(SECRET_KEY));
        assert!(!llm_json.contains("apiKey"));
        assert!(llm_json.contains("https://api.example.com"));

        // Verify collection indexed summary columns.
        let (wf, scene_count, lora): (Option<String>, i64, Option<String>) = conn.query_row(
            "SELECT workflow_name, scene_count, character_lora FROM studio_collections WHERE id = 'col-1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(wf.as_deref(), Some("NoobAI-VPred-V1"));
        assert_eq!(scene_count, 2);
        assert_eq!(lora.as_deref(), Some("hero_v1.safetensors"));

        // Verify normalized run_outputs row.
        let (filename, asset_sha): (String, Option<String>) = conn.query_row(
            "SELECT filename, asset_sha256 FROM run_outputs WHERE run_id = 'run-1' AND position = 0",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(filename, "out_001.png");
        assert_eq!(asset_sha.as_deref(), Some(SHA_A));

        // Verify LoRA project unification (prediction_type, watermark mask, exclusion).
        let pred_type: String = conn.query_row(
            "SELECT prediction_type FROM lora_projects WHERE name = 'style_alpha'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(pred_type, "vpred");

        let mask_json: Option<String> = conn.query_row(
            "SELECT mask_rects_json FROM lora_project_items WHERE project_name = 'style_alpha' AND sha256 = ?1",
            params![SHA_A],
            |r| r.get(0),
        )?;
        assert!(mask_json.as_deref().is_some_and(|s| s.contains("0.85")));

        let excluded: i64 = conn.query_row(
            "SELECT excluded FROM lora_project_items WHERE project_name = 'style_alpha' AND sha256 = ?1",
            params![SHA_B],
            |r| r.get(0),
        )?;
        assert_eq!(excluded, 1);

        // Verify settings imported without secret key.
        let theme: String = conn.query_row(
            "SELECT value FROM settings WHERE key = 'theme'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(theme, "dark");
        let secret_setting_count: i64 = conn.query_row(
            "SELECT COUNT(1) FROM settings WHERE key = 'unexpectedSecretToken'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(secret_setting_count, 0);

        Ok::<_, StoreError>(())
    })?;
    Ok(())
}
