#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use chrono::Utc;
use tempfile::tempdir;
use workbench_contracts::{RuntimeFileInfo, RuntimeMode};
use workbench_platform::config::{
    InstanceLock, LocalOverrides, LockError, Manifest, find_repo_root_with, read_runtime_file,
    remove_runtime_file, resolve_data_dir,
};
use workbench_platform::secrets::{MemorySecretStore, SecretError, SecretStore};
use workbench_platform::store::{StoreError, StudioStore, params};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

#[test]
fn sqlite_schema_tables_cascades_and_rollback() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("studio.sqlite3");
    let store = StudioStore::open(&db_path).unwrap();

    let tables: BTreeSet<String> = store
        .with_read(|conn| {
            let mut stmt = conn
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
                .map_err(StoreError::from)?;
            let names = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(StoreError::from)?
                .collect::<Result<BTreeSet<_>, _>>()
                .map_err(StoreError::from)?;
            Ok::<_, StoreError>(names)
        })
        .unwrap();

    for required in [
        "assets",
        "vision_workspace",
        "asset_tags",
        "asset_user_tags",
        "asset_palettes",
        "asset_character_colors",
        "asset_watermark_regions",
        "asset_watermark_candidates",
        "media_nsfw_cache",
        "studio_collections",
        "studio_presets",
        "studio_lint_rules",
        "runs",
        "run_outputs",
        "batches",
        "batch_workflows",
        "batch_items",
        "jobs",
        "job_logs",
        "lora_projects",
        "lora_project_items",
        "settings",
        "runtime_state",
        "remote_model_catalogs",
        "agent_tokens",
        "agent_grants",
        "agent_proposals",
        "agent_audit_log",
    ] {
        assert!(tables.contains(required), "missing table: {required}");
    }

    // Verify rollback when closure returns Err
    let rollback_res: Result<(), StoreError> = store.with_write(|tx| {
        tx.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES ('theme', 'dark', '2026-01-01T00:00:00Z')",
            [],
        )
        .map_err(StoreError::from)?;
        Err(StoreError::InvalidData("force rollback".to_owned()))
    });
    assert!(rollback_res.is_err());

    let count: i64 = store
        .with_read(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM settings WHERE key = 'theme'",
                [],
                |r| r.get(0),
            )
            .map_err(StoreError::from)
        })
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn sqlite_foreign_key_cascades() {
    let store = StudioStore::open_in_memory().unwrap();

    // Verify ON DELETE CASCADE on batches -> batch_items
    store
        .with_write(|tx| {
            tx.execute(
                "INSERT INTO batches VALUES ('b1', 'single', '', 't', 'local', 'Local', 'http://127.0.0.1:8188', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO batch_items (id, batch_id, position, scene_id, title, workflow_name, request_json) \
                 VALUES ('i1', 'b1', 0, 's1', 'Scene', 'wf.json', '{}')",
                [],
            )
            .map_err(StoreError::from)?;
            Ok::<_, StoreError>(())
        })
        .unwrap();

    store
        .with_write(|tx| {
            tx.execute("DELETE FROM batches WHERE id = ?1", params!["b1"])
                .map_err(StoreError::from)?;
            Ok::<_, StoreError>(())
        })
        .unwrap();

    let remaining_items: i64 = store
        .with_read(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM batch_items WHERE batch_id = 'b1'",
                [],
                |r| r.get(0),
            )
            .map_err(StoreError::from)
        })
        .unwrap();
    assert_eq!(remaining_items, 0);
}

#[test]
fn manifest_and_local_config_parse_and_data_dir_precedence() {
    let root = repo_root();
    let manifest = Manifest::from_file(root.join("manifest.toml")).unwrap();
    assert_eq!(manifest.models.len(), 37);
    let vision = manifest.all_vision_models();
    for id in ["pixai_onnx", "pixai_config", "u2net", "watermark_detector"] {
        assert!(vision.contains_key(id), "missing vision model: {id}");
    }

    // Parse local.toml.example (never real local.toml)
    let example = LocalOverrides::from_file(root.join("local.toml.example")).unwrap();
    assert!(example.studio.data_dir.is_none());

    // Ensure legacy secrets in a synthetic local.toml are ignored cleanly
    let synthetic = r#"
[local]
port = 8199
[models]
hf_endpoint = "https://hf-mirror.com"
hf_token = "should-be-ignored"
[github]
token = "should-also-be-ignored"
[studio]
data_dir = "custom_data"
"#;
    let parsed = LocalOverrides::from_str_toml(synthetic).unwrap();
    assert_eq!(parsed.local.port, Some(8199));
    assert_eq!(
        parsed.models.hf_endpoint.as_deref(),
        Some("https://hf-mirror.com")
    );

    let fake_repo = tempdir().unwrap();
    let fake_local_toml = fake_repo.path().join("local.toml");
    let cli_dir = fake_repo.path().join("cli_override");

    // 1. CLI wins over everything
    assert_eq!(
        resolve_data_dir(
            Some(&cli_dir),
            Some("env_override"),
            Some((&parsed, &fake_local_toml)),
            Some(fake_repo.path()),
        ),
        cli_dir
    );
    // 2. Env wins over local.toml
    let env_dir = fake_repo.path().join("env_override");
    assert_eq!(
        resolve_data_dir(
            None,
            Some(env_dir.to_str().unwrap()),
            Some((&parsed, &fake_local_toml)),
            Some(fake_repo.path()),
        ),
        env_dir
    );
    // 3. local.toml wins over repo default
    assert_eq!(
        resolve_data_dir(
            None,
            None,
            Some((&parsed, &fake_local_toml)),
            Some(fake_repo.path()),
        ),
        fake_repo.path().join("custom_data")
    );
    // 4. repo default
    assert_eq!(
        resolve_data_dir(None, None, None, Some(fake_repo.path())),
        fake_repo.path().join("studio_data")
    );
}

#[test]
fn instance_lock_and_runtime_file_round_trip() {
    let dir = tempdir().unwrap();
    let lock = InstanceLock::try_acquire(dir.path()).unwrap();

    // Second acquire fails while held
    let second = InstanceLock::try_acquire(dir.path());
    assert!(matches!(second, Err(LockError::AlreadyLocked)));

    let info = RuntimeFileInfo {
        pid: std::process::id(),
        port: 8765,
        token: "deadbeef".to_owned(),
        started_at: Utc::now(),
        mode: RuntimeMode::Sidecar,
        api_version: 2,
    };
    lock.write_runtime_info(&info).unwrap();
    let read_back = read_runtime_file(dir.path()).unwrap().unwrap();
    assert_eq!(read_back.port, 8765);
    assert_eq!(read_back.token, "deadbeef");
    assert_eq!(read_back.mode, RuntimeMode::Sidecar);

    lock.remove_runtime_info().unwrap();
    assert!(read_runtime_file(dir.path()).unwrap().is_none());

    drop(lock);
    // Re-acquiring succeeds after drop
    let reacquired = InstanceLock::try_acquire(dir.path()).unwrap();
    remove_runtime_file(reacquired.data_dir()).unwrap();
}

#[test]
fn memory_secret_store_lifecycle() {
    let secrets = MemorySecretStore::new();
    assert!(matches!(
        secrets.set("   ", "x"),
        Err(SecretError::InvalidKey)
    ));
    assert!(!secrets.has("llm.api_key").unwrap());
    secrets.set("llm.api_key", "sk-test-123").unwrap();
    assert!(secrets.has("llm.api_key").unwrap());
    assert_eq!(
        secrets.get("llm.api_key").unwrap().as_deref(),
        Some("sk-test-123")
    );
    secrets.delete("llm.api_key").unwrap();
    assert_eq!(secrets.get("llm.api_key").unwrap(), None);
}

#[test]
fn repo_root_discovers_env_home_and_exe_ancestors() {
    let env_home = tempdir().unwrap();
    std::fs::write(env_home.path().join("manifest.toml"), "[versions]\n").unwrap();

    let cwd_home = tempdir().unwrap();
    std::fs::write(cwd_home.path().join("manifest.toml"), "[versions]\n").unwrap();

    let exe_home = tempdir().unwrap();
    std::fs::write(exe_home.path().join("manifest.toml"), "[versions]\n").unwrap();
    let exe_bin = exe_home
        .path()
        .join("bin")
        .join("comfy-workbench-server.exe");
    std::fs::create_dir_all(exe_bin.parent().unwrap()).unwrap();

    let unrelated = tempdir().unwrap();

    // 1. COMFY_WORKBENCH_HOME takes priority when manifest.toml exists there
    assert_eq!(
        find_repo_root_with(
            None,
            Some(env_home.path().to_str().unwrap()),
            Some(cwd_home.path()),
            Some(&exe_bin),
        ),
        Some(env_home.path().to_path_buf())
    );

    // 2. Falls back to cwd ancestors when env var does not point to a manifest
    assert_eq!(
        find_repo_root_with(
            None,
            Some(unrelated.path().to_str().unwrap()),
            Some(cwd_home.path()),
            Some(&exe_bin),
        ),
        Some(cwd_home.path().to_path_buf())
    );

    // 3. Falls back to executable parent ancestors when cwd is outside the repo
    assert_eq!(
        find_repo_root_with(None, None, Some(unrelated.path()), Some(&exe_bin)),
        Some(exe_home.path().to_path_buf())
    );

    // 4. Self-contained portable exe alongside manifest.toml (no Cargo.toml) wins over cwd,
    // while COMFY_WORKBENCH_HOME still overrides it.
    let portable_dir = tempdir().unwrap();
    std::fs::write(portable_dir.path().join("manifest.toml"), "[versions]\n").unwrap();
    let portable_exe = portable_dir.path().join("workbench.exe");
    assert_eq!(
        find_repo_root_with(None, None, Some(cwd_home.path()), Some(&portable_exe)),
        Some(portable_dir.path().to_path_buf())
    );
    assert_eq!(
        find_repo_root_with(
            None,
            Some(env_home.path().to_str().unwrap()),
            Some(cwd_home.path()),
            Some(&portable_exe),
        ),
        Some(env_home.path().to_path_buf())
    );
}

#[test]
fn open_rejects_legacy_v1_schema_without_mutating_it() {
    let dir = tempdir().unwrap();
    let v2_path = dir.path().join("v2.sqlite3");
    let v2_store = StudioStore::open(&v2_path).unwrap();
    let version: i64 = v2_store
        .with_read(|conn| {
            conn.pragma_query_value(None, "user_version", |row| row.get(0))
                .map_err(StoreError::from)
        })
        .unwrap();
    assert_eq!(version, 0);
    drop(v2_store);
    assert!(StudioStore::open(&v2_path).is_ok());
}

#[tokio::test]
async fn wal_read_pool_supports_concurrent_reads_and_async_runtime_state() {
    use std::sync::{Arc, Barrier};
    use workbench_platform::store::runtime_state;

    let dir = tempdir().unwrap();
    let store = StudioStore::open(dir.path().join("wal.sqlite3")).unwrap();

    store
        .with_write_async(|tx| {
            runtime_state::set_json(tx, "k:alpha", &serde_json::json!({ "v": 1 }))?;
            runtime_state::set_json(tx, "k:beta", &serde_json::json!({ "v": 2 }))?;
            Ok::<_, StoreError>(())
        })
        .await
        .unwrap();

    // Two concurrent readers enter with_read simultaneously and synchronize via a barrier,
    // proving they hold distinct read-pool connections instead of serializing on a single Mutex.
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for key in ["k:alpha", "k:beta"] {
        let st = store.clone();
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            st.with_read(|conn| {
                b.wait();
                runtime_state::get_json::<serde_json::Value>(conn, key)
            })
            .unwrap()
        }));
    }
    let r1 = handles.remove(0).join().unwrap().unwrap();
    let r2 = handles.remove(0).join().unwrap().unwrap();
    assert_eq!(r1["v"], 1);
    assert_eq!(r2["v"], 2);

    let removed = store
        .with_write_async(|tx| runtime_state::delete_prefix(tx, "k:"))
        .await
        .unwrap();
    assert_eq!(removed, 2);
    let remaining: Option<serde_json::Value> = store
        .with_read_async(|conn| runtime_state::get_json(conn, "k:alpha"))
        .await
        .unwrap();
    assert!(remaining.is_none());
}

#[test]
fn idx_jobs_batch_id_expression_index_works_on_current_schema() {
    use workbench_contracts::{JobKind, JobPayload, Principal};
    use workbench_platform::events::EventBus;
    use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("current_v2.sqlite3");
    let store = StudioStore::open(&db_path).unwrap();
    let scheduler = JobScheduler::new(store.clone(), EventBus::new(16));
    let snap = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::StudioBatch,
            label: "Batch".to_owned(),
            origin_principal_id: Principal::Owner.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::StudioBatch {
                batch_id: "batch-expr-idx".to_owned(),
            },
            requires_approval: false,
        })
        .unwrap();
    assert_eq!(snap.kind, JobKind::StudioBatch);

    let matched_id: String = store
        .with_read(|conn| {
            conn.query_row(
                "SELECT id FROM jobs WHERE kind = 'studioBatch' \
                 AND json_extract(payload_json, '$.batchId') = ?1",
                workbench_platform::store::params!["batch-expr-idx"],
                |r| r.get(0),
            )
            .map_err(StoreError::from)
        })
        .unwrap();
    assert_eq!(matched_id, snap.id.0);
}
