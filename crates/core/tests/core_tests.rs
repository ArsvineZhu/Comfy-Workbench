#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use tempfile::tempdir;
use workbench_contracts::{
    AgentCapability, DomainEvent, ErrorCode, JobKind, JobPayload, JobStatus, Principal, SettingsMap,
};
use workbench_core::{
    AppServices, CoreBootstrapConfig, LocalOverrides, resolve_comfy_python_exe_with,
    resolve_worker_python_exe_with,
};
use workbench_platform::events::DefaultEventGrantChecker;
use workbench_platform::jobs::EnqueueJobRequest;

fn boot_isolated() -> (tempfile::TempDir, std::sync::Arc<AppServices>) {
    let dir = tempdir().unwrap();
    let cfg = CoreBootstrapConfig {
        data_dir: dir.path().to_path_buf(),
        in_memory_db: true,
        ..Default::default()
    };
    let services = AppServices::boot(&cfg).unwrap();
    (dir, services)
}

#[tokio::test]
async fn boot_startup_reconciles_orphans_and_shuts_down_cleanly() {
    let (_dir, services) = boot_isolated();

    let job = services
        .jobs
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ModelDownload,
            label: "orphan download".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let _ = services.jobs.mark_running(&job.id).unwrap();

    services.startup();

    let snap = services.jobs.snapshot(&job.id).unwrap().unwrap();
    assert_eq!(snap.status, JobStatus::Failed);
    assert!(snap.error.as_deref().unwrap_or("").contains("restart"));

    services.shutdown().await;
}

#[test]
fn settings_schema_validation_persistence_and_events() {
    let (_dir, services) = boot_isolated();
    let schema = services.settings.schema();
    assert!(schema.categories.contains_key("compute"));
    assert!(schema.categories.contains_key("appearance"));
    assert_eq!(schema.categories["appearance"]["locale"].default, "zh-CN");

    let initial = services.settings.get_all().unwrap();
    assert_eq!(initial.get("locale").map(String::as_str), Some("zh-CN"));
    assert_eq!(
        initial.get("computeTarget").map(String::as_str),
        Some("cloud")
    );

    // Agent cannot mutate workspace settings
    let agent = Principal::Agent {
        token_id: "tok-1".to_owned(),
        capabilities: vec![AgentCapability::MetaRead],
        expires_at: None,
    };
    let mut patch = BTreeMap::new();
    patch.insert("locale".to_owned(), "en-US".to_owned());
    let err = services
        .settings
        .update(&agent, &SettingsMap::from(patch.clone()))
        .unwrap_err();
    assert_eq!(err.to_api_error().code, ErrorCode::Forbidden);

    // Unknown key rejected
    let mut bad_key = BTreeMap::new();
    bad_key.insert("doesNotExist".to_owned(), "1".to_owned());
    let err = services
        .settings
        .update(&Principal::Owner, &SettingsMap::from(bad_key))
        .unwrap_err();
    assert_eq!(err.to_api_error().code, ErrorCode::ValidationError);

    // Invalid choice rejected
    let mut bad_choice = BTreeMap::new();
    bad_choice.insert("locale".to_owned(), "fr-FR".to_owned());
    let err = services
        .settings
        .update(&Principal::Owner, &SettingsMap::from(bad_choice))
        .unwrap_err();
    assert_eq!(err.to_api_error().code, ErrorCode::ValidationError);

    // Valid owner update persists and emits SettingsChanged
    let mut rx = services.events.subscribe_for(
        Principal::Owner,
        std::sync::Arc::new(DefaultEventGrantChecker),
    );
    let updated = services
        .settings
        .update(&Principal::Owner, &SettingsMap::from(patch))
        .unwrap();
    assert_eq!(updated.get("locale").map(String::as_str), Some("en-US"));

    let persisted = services.settings.get_all().unwrap();
    assert_eq!(persisted.get("locale").map(String::as_str), Some("en-US"));

    let ev = rx.try_recv().unwrap();
    let keys = match ev.event {
        DomainEvent::SettingsChanged { keys, .. } => keys,
        _ => Vec::new(),
    };
    assert_eq!(keys, vec!["locale".to_owned()]);
}

#[test]
fn dictionary_reload_picks_up_user_whitelist_csv() {
    let (dir, services) = boot_isolated();
    let (_, initial_len) = services.dictionary_stats();
    assert_eq!(initial_len, 0);

    let tags_dir = dir.path().join("tags");
    workbench_dictionary::append_whitelist_tag(&tags_dir, "custom_core_tag", None, None).unwrap();
    services.reload_dictionary().unwrap();

    let (_, after_len) = services.dictionary_stats();
    assert_eq!(after_len, 1);
    let lookup = services
        .dictionary
        .read()
        .unwrap()
        .lookup_one("custom_core_tag");
    assert!(lookup.found);
}

#[test]
fn settings_audience_filtering_internal_rejection_and_loopback_client() {
    let (_dir, services) = boot_isolated();
    let owner_schema = services.settings.schema_for(&Principal::Owner);
    assert!(owner_schema.categories["runtime"].contains_key("localComfyPort"));
    assert!(!owner_schema.categories["runtime"].contains_key("comfyConnectTimeoutSecs"));

    let agent = Principal::Agent {
        token_id: "ag-settings".to_owned(),
        capabilities: vec![AgentCapability::MetaRead],
        expires_at: None,
    };
    let agent_schema = services.settings.schema_for(&agent);
    let agent_keys: Vec<&String> = agent_schema
        .categories
        .values()
        .flat_map(|cat| cat.keys())
        .collect();
    assert!(agent_keys.iter().any(|k| *k == "locale"));
    assert!(!agent_keys.iter().any(|k| *k == "palette"));
    assert!(!agent_keys.iter().any(|k| *k == "localComfyPort"));

    let agent_vals = services.settings.get_all_for(&agent).unwrap();
    assert!(agent_vals.contains_key("locale"));
    assert!(!agent_vals.contains_key("palette"));

    let mut internal_patch = std::collections::BTreeMap::new();
    internal_patch.insert("comfyConnectTimeoutSecs".to_owned(), "15".to_owned());
    let err = services
        .settings
        .update(&Principal::Owner, &SettingsMap::from(internal_patch))
        .unwrap_err();
    let api_err = err.to_api_error();
    assert_ne!(api_err.code, ErrorCode::InternalError);

    assert!(workbench_core::loopback_http_client().is_ok());
}

fn write_dummy_python(path: &std::path::Path) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, b"").unwrap();
}

#[test]
fn python_exe_precedence_discovers_portable_and_venv() {
    let root = tempdir().unwrap();
    let worker_venv = if cfg!(windows) {
        root.path()
            .join("python")
            .join(".venv")
            .join("Scripts")
            .join("python.exe")
    } else {
        root.path()
            .join("python")
            .join(".venv")
            .join("bin")
            .join("python")
    };
    write_dummy_python(&worker_venv);

    let empty_cfg = CoreBootstrapConfig::default();
    let empty_ov = LocalOverrides::default();
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        worker_venv
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        worker_venv
    );

    let repo_venv = if cfg!(windows) {
        root.path().join(".venv").join("Scripts").join("python.exe")
    } else {
        root.path().join(".venv").join("bin").join("python")
    };
    write_dummy_python(&repo_venv);
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        repo_venv
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        repo_venv
    );

    let portable = if cfg!(windows) {
        root.path()
            .join("runtime")
            .join("python")
            .join("python.exe")
    } else {
        root.path()
            .join("runtime")
            .join("python")
            .join("bin")
            .join("python")
    };
    write_dummy_python(&portable);
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        portable
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &empty_ov, Some(root.path()), None),
        portable
    );
}

#[test]
fn worker_and_comfy_python_precedence_differ_on_local_override() {
    let root = tempdir().unwrap();
    let portable = if cfg!(windows) {
        root.path()
            .join("runtime")
            .join("python")
            .join("python.exe")
    } else {
        root.path()
            .join("runtime")
            .join("python")
            .join("bin")
            .join("python")
    };
    write_dummy_python(&portable);

    let empty_cfg = CoreBootstrapConfig::default();
    let mut local_ov = LocalOverrides::default();
    local_ov.local.python_exe = Some("custom-local-python".to_owned());
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &local_ov, Some(root.path()), None),
        std::path::PathBuf::from("custom-local-python")
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &local_ov, Some(root.path()), None),
        portable
    );
    assert_eq!(
        resolve_worker_python_exe_with(&empty_cfg, &local_ov, None, None),
        std::path::PathBuf::from("custom-local-python")
    );
    assert_eq!(
        resolve_comfy_python_exe_with(&empty_cfg, &local_ov, Some(root.path()), Some("env-python")),
        std::path::PathBuf::from("env-python")
    );
    assert_eq!(
        resolve_worker_python_exe_with(
            &empty_cfg,
            &local_ov,
            Some(root.path()),
            Some("env-python")
        ),
        std::path::PathBuf::from("env-python")
    );

    let explicit_cfg = CoreBootstrapConfig {
        python_executable: Some(std::path::PathBuf::from("explicit-python")),
        ..Default::default()
    };
    assert_eq!(
        resolve_comfy_python_exe_with(
            &explicit_cfg,
            &local_ov,
            Some(root.path()),
            Some("env-python")
        ),
        std::path::PathBuf::from("explicit-python")
    );
    assert_eq!(
        resolve_worker_python_exe_with(
            &explicit_cfg,
            &local_ov,
            Some(root.path()),
            Some("env-python")
        ),
        std::path::PathBuf::from("explicit-python")
    );
}
