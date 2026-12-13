#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use tempfile::tempdir;
use workbench_contracts::{
    AgentCapability, ConfigAudience, ConfigMutability, ErrorCode, JobKind, JobPayload, JobStatus,
    Principal,
};
use workbench_platform::config::{
    ConfigRegistry, ConfigWriteError, LocalOverrides, Manifest, validate_value,
};
use workbench_platform::error::DiagnosticError;
use workbench_platform::events::EventBus;
use workbench_platform::files::FileError;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::store::{StoreError, StudioStore};
use workbench_platform::telemetry::{
    TraceContext, attach_diagnostics_sink, current_trace_id, init_early_telemetry, redact_secrets,
    spawn_traced, with_trace_context,
};

#[test]
fn config_registry_enforces_bounds_audience_and_mutability() {
    let reg = ConfigRegistry::embedded().unwrap();
    let full = reg.full_schema();
    assert!(full.categories.contains_key("compute"));
    assert!(full.categories.contains_key("appearance"));
    assert!(full.categories.contains_key("runtime"));
    assert!(full.categories.contains_key("intelligence"));

    for desc in reg.descriptors().values() {
        assert!(
            validate_value(desc, &desc.default).is_ok(),
            "default for '{}' should pass descriptor validation",
            desc.key
        );
    }

    let owner = Principal::Owner;
    let agent = Principal::Agent {
        token_id: "tok-cfg".to_owned(),
        capabilities: vec![AgentCapability::MetaRead],
        expires_at: None,
    };

    let owner_schema = reg.schema_for(&owner);
    assert!(owner_schema.categories["runtime"].contains_key("localComfyPort"));
    assert!(!owner_schema.categories["runtime"].contains_key("comfyConnectTimeoutSecs"));
    assert!(owner_schema.categories["intelligence"].contains_key("llmModel"));
    assert!(!owner_schema.categories["intelligence"].contains_key("llmTemperature"));

    let agent_schema = reg.schema_for(&agent);
    assert!(!agent_schema.categories.contains_key("runtime"));
    assert!(agent_schema.categories["compute"].contains_key("computeTarget"));
    assert!(!agent_schema.categories["compute"].contains_key("defaultStageProfile"));
    assert!(!agent_schema.categories.contains_key("intelligence"));

    assert_eq!(
        reg.validate_write(&agent, "computeTarget", "local"),
        Err(ConfigWriteError::Forbidden)
    );
    assert_eq!(
        reg.validate_write(&owner, "localComfyPort", "8189"),
        Err(ConfigWriteError::NotHotReloadable(
            "localComfyPort".to_owned(),
            "restartRequired",
        ))
    );
    assert_eq!(
        reg.validate_write(&owner, "comfyConnectTimeoutSecs", "15"),
        Err(ConfigWriteError::InternalReadOnly(
            "comfyConnectTimeoutSecs".to_owned()
        ))
    );
    assert!(matches!(
        reg.validate_write(&owner, "llmTimeoutSecs", "0"),
        Err(ConfigWriteError::InvalidValue { .. })
    ));
    assert!(matches!(
        reg.validate_write(&owner, "llmBaseUrl", "http://"),
        Err(ConfigWriteError::InvalidValue { .. })
    ));
    assert_eq!(
        reg.validate_write(&owner, "llmTimeoutSecs", " 15 "),
        Ok("15".to_owned())
    );

    let mut mut_schema = full;
    let port_desc = mut_schema
        .categories
        .get_mut("runtime")
        .unwrap()
        .get_mut("localComfyPort")
        .unwrap();
    assert_eq!(port_desc.audience, ConfigAudience::Owner);
    assert_eq!(port_desc.mutability, ConfigMutability::RestartRequired);

    let mut manifest = Manifest::embedded_default().unwrap();
    manifest.local_defaults.port = 8190;
    let mut local = LocalOverrides::default();
    local.local.port = Some(8299);
    local.local.listen = Some("127.0.0.2".to_owned());
    assert_eq!(
        reg.resolve_local_comfy_endpoint(&manifest, &local, None),
        ("127.0.0.2".to_owned(), 8299)
    );

    let empty_local = LocalOverrides::default();
    let prefs = BTreeMap::new();
    assert_eq!(
        reg.resolve_local_comfy_endpoint(&manifest, &empty_local, Some(&prefs)),
        ("127.0.0.1".to_owned(), 8190)
    );
}

#[tokio::test]
async fn diagnostic_error_projects_safe_api_error_and_propagates_trace_id() {
    let dir = tempdir().unwrap();
    init_early_telemetry(None).unwrap();
    let diag_path = attach_diagnostics_sink(dir.path()).unwrap();

    let ctx = TraceContext::from_trace_id("trace-error-proj-01");
    let api_err = with_trace_context(ctx, async {
        let secret_path_err = FileError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            r"C:\Users\SecretUser\private\studio.sqlite3",
        ));
        let store_err = StoreError::InvalidData("SELECT * FROM secret_tokens failed".to_owned());
        let _ = store_err.to_api_error();
        DiagnosticError::from(&secret_path_err).to_api_error()
    })
    .await;

    assert_eq!(api_err.code, ErrorCode::InternalError);
    assert_eq!(api_err.trace_id.as_deref(), Some("trace-error-proj-01"));
    assert!(!api_err.message.contains("SecretUser"));
    assert!(!api_err.message.contains("studio.sqlite3"));

    tracing::info!(
        token = "Bearer top-secret-token-value",
        "checking redaction cw_ag_1234567890abcdef"
    );

    let log_text = std::fs::read_to_string(&diag_path).unwrap();
    assert!(log_text.contains("trace-error-proj-01"));
    assert!(log_text.contains("SecretUser"));
    assert!(!log_text.contains("top-secret-token-value"));
    assert!(!log_text.contains("1234567890abcdef"));
    assert!(log_text.contains("[REDACTED]"));

    let redacted = redact_secrets("Authorization: Bearer abc123456, hf_secret_token_xyz");
    assert!(!redacted.contains("abc123456"));
    assert!(!redacted.contains("secret_token_xyz"));

    let complex = redact_secrets(
        r#"token="sec1" api_key='sec2' token= sec3 {"token":"sec4","api_key":"sec5","authorization":"Bearer sec6"}"#,
    );
    for leaked in ["sec1", "sec2", "sec3", "sec4", "sec5", "sec6"] {
        assert!(
            !complex.contains(leaked),
            "secret {leaked} leaked in {complex}"
        );
    }
}

#[tokio::test]
async fn trace_context_propagates_across_spawn_jobs_and_events() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(32);
    let mut rx = bus.subscribe_raw();
    let scheduler = JobScheduler::new(store, bus);

    let ctx = TraceContext::from_trace_id("trace-causal-99");
    let sched_clone = scheduler.clone();
    let job_id = with_trace_context(ctx, async move {
        let handle = spawn_traced(async move {
            assert_eq!(current_trace_id().as_deref(), Some("trace-causal-99"));
            let snap = sched_clone
                .enqueue(EnqueueJobRequest {
                    kind: JobKind::LocalSync,
                    label: "Traced job".to_owned(),
                    origin_principal_id: "owner".to_owned(),
                    resource_ref: None,
                    payload: JobPayload::LocalSync,
                    requires_approval: false,
                })
                .unwrap();
            assert_eq!(snap.trace_id.as_deref(), Some("trace-causal-99"));

            let sched_for_work = sched_clone.clone();
            let jid = snap.id.clone();
            sched_clone
                .run_job(
                    &snap.id,
                    |_cancel| async move {
                        let log = sched_for_work
                            .append_log(&jid, "info", "inside traced job")
                            .unwrap();
                        assert_eq!(log.trace_id.as_deref(), Some("trace-causal-99"));
                        Ok::<_, workbench_platform::jobs::JobError>(())
                    },
                    |()| None,
                    |_| false,
                    None,
                )
                .await
                .unwrap();
            snap.id
        });
        handle.await.unwrap()
    })
    .await;

    let final_snap = scheduler.snapshot(&job_id).unwrap().unwrap();
    assert_eq!(final_snap.status, JobStatus::Succeeded);
    assert_eq!(final_snap.trace_id.as_deref(), Some("trace-causal-99"));

    let logs = scheduler.logs_since(&job_id, 1).unwrap();
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].trace_id.as_deref(), Some("trace-causal-99"));

    let mut saw_trace = false;
    while let Ok(ev) = rx.try_recv() {
        assert_eq!(ev.trace_id.as_deref(), Some("trace-causal-99"));
        saw_trace = true;
    }
    assert!(saw_trace);
}
