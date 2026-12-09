#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use tempfile::tempdir;
use workbench_contracts::{
    AgentCapability, DomainEvent, ErrorCode, JobKind, JobPayload, JobStatus, Principal, SettingsMap,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::events::DefaultEventGrantChecker;
use workbench_platform::jobs::EnqueueJobRequest;

fn boot_isolated() -> (tempfile::TempDir, std::sync::Arc<AppServices>) {
    let dir = tempdir().unwrap();
    let cfg = CoreBootstrapConfig {
        data_dir: dir.path().to_path_buf(),
        in_memory_db: true,
        ..Default::default()
    };
    let services = AppServices::boot(cfg).unwrap();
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

    services.startup().await;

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
