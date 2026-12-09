#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Arc;

use chrono::Utc;
use workbench_contracts::{
    AgentCapability, DomainEvent, JobInputPrompt, JobKind, JobPayload, JobResultPayload, JobStatus,
    Principal, PromptReplyParams, ResourceKind, ResourceRef, Sensitivity,
};
use workbench_platform::events::{EventBus, EventGrantChecker};
use workbench_platform::jobs::{EnqueueJobRequest, JobError, JobScheduler};
use workbench_platform::store::StudioStore;

#[tokio::test]
async fn event_bus_filters_by_principal_grant_and_sensitivity() {
    let bus = EventBus::new(64);
    let owner = Principal::Owner;
    let agent = Principal::Agent {
        token_id: "tok-agent-1".to_owned(),
        capabilities: vec![AgentCapability::SceneRead],
        expires_at: None,
    };

    let grant_checker: Arc<dyn EventGrantChecker> = Arc::new(
        |principal: &Principal, ev: &workbench_contracts::TaggedEvent| {
            if principal.is_owner() {
                return true;
            }
            if ev.sensitivity == Sensitivity::SensitiveMedia {
                return false;
            }
            match &ev.resource_ref {
                None => ev.sensitivity == Sensitivity::Public,
                Some(r) => r.kind == ResourceKind::Scene && r.id == "scene-allowed",
            }
        },
    );

    let mut owner_rx = bus.subscribe_for(owner, Arc::clone(&grant_checker));
    let mut agent_rx = bus.subscribe_for(agent, grant_checker);

    // 1. Public event -> both see it
    bus.publish(
        None,
        Sensitivity::Public,
        DomainEvent::InstanceStatusChanged {
            active_url: Some("http://127.0.0.1:8188".to_owned()),
            online: true,
        },
    );
    // 2. Ungranted scene -> agent drops it
    bus.publish(
        Some(ResourceRef {
            kind: ResourceKind::Scene,
            id: "scene-private".to_owned(),
        }),
        Sensitivity::UserContent,
        DomainEvent::RunUpdated {
            submission_id: "sub-private".to_owned(),
            state: "running".to_owned(),
            updated_at: Utc::now(),
        },
    );
    // 3. SensitiveMedia on granted scene -> agent drops it
    bus.publish(
        Some(ResourceRef {
            kind: ResourceKind::Scene,
            id: "scene-allowed".to_owned(),
        }),
        Sensitivity::SensitiveMedia,
        DomainEvent::ComfyPreview {
            prompt_id: "p1".to_owned(),
            node_id: None,
            mime_type: "image/jpeg".to_owned(),
            data_url: "data:image/jpeg;base64,AAA".to_owned(),
        },
    );
    // 4. Allowed scene non-sensitive event -> both see it
    bus.publish(
        Some(ResourceRef {
            kind: ResourceKind::Scene,
            id: "scene-allowed".to_owned(),
        }),
        Sensitivity::UserContent,
        DomainEvent::RunUpdated {
            submission_id: "sub-allowed".to_owned(),
            state: "succeeded".to_owned(),
            updated_at: Utc::now(),
        },
    );

    // Owner receives all 4
    for expected_id in 1..=4_u64 {
        let ev = owner_rx.recv().await.unwrap();
        assert_eq!(ev.id, expected_id);
    }

    // Agent receives ONLY #1 and #4
    let first = agent_rx.recv().await.unwrap();
    assert_eq!(first.id, 1);
    let second = agent_rx.recv().await.unwrap();
    assert_eq!(second.id, 4);
}

#[tokio::test]
async fn job_scheduler_approval_input_and_completion() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let mut rx = bus.subscribe_raw();
    let scheduler = JobScheduler::new(store, bus);

    // 1. Approval gated job
    let snap = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabUp,
            label: "Launch L4".to_owned(),
            origin_principal_id: "tok-agent-1".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: true,
        })
        .unwrap();
    assert_eq!(snap.status, JobStatus::AwaitingApproval);

    assert!(matches!(
        scheduler.mark_running(&snap.id),
        Err(JobError::InvalidTransition { .. })
    ));

    let approved = scheduler.approve(&snap.id).unwrap();
    assert_eq!(approved.status, JobStatus::Queued);

    let (running, _cancel_tok) = scheduler.mark_running(&snap.id).unwrap();
    assert_eq!(running.status, JobStatus::Running);
    assert!(running.started_at.is_some());

    // Logs & interactive input round-trip
    let log1 = scheduler
        .append_log(&snap.id, "info", "Mounting Drive")
        .unwrap();
    assert_eq!(log1.seq, 1);
    let waiter = scheduler
        .request_input(
            &snap.id,
            JobInputPrompt {
                prompt_id: "drive-1".to_owned(),
                kind: "colab_drivemount_auth".to_owned(),
                prompt: "Press Enter".to_owned(),
                url: Some("https://accounts.google.com/auth".to_owned()),
            },
        )
        .unwrap();
    assert_eq!(
        scheduler.snapshot(&snap.id).unwrap().unwrap().status,
        JobStatus::WaitingInput
    );

    scheduler
        .submit_input(
            &snap.id,
            PromptReplyParams {
                prompt_id: "drive-1".to_owned(),
                reply: "\n".to_owned(),
                cancelled: false,
            },
        )
        .unwrap();
    let reply = waiter.await.unwrap();
    assert_eq!(reply.prompt_id, "drive-1");
    assert!(!reply.cancelled);

    let done = scheduler
        .complete(
            &snap.id,
            Some(&JobResultPayload::ColabUp {
                session: "s1".to_owned(),
                tunnel_active: true,
                online: true,
                url: Some("http://127.0.0.1:8188".to_owned()),
            }),
        )
        .unwrap();
    assert_eq!(done.status, JobStatus::Succeeded);
    assert_eq!(scheduler.logs_since(&snap.id, 1).unwrap().len(), 1);
    assert!(rx.try_recv().is_ok());
}

#[tokio::test]
async fn job_scheduler_validates_and_resolves_prompt_id() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let scheduler = JobScheduler::new(store, bus);

    let snap = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabUp,
            label: "Drive auth".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let _ = scheduler.mark_running(&snap.id).unwrap();

    let waiter1 = scheduler
        .request_input(
            &snap.id,
            JobInputPrompt {
                prompt_id: "drive-1".to_owned(),
                kind: "colab_drivemount_auth".to_owned(),
                prompt: "Press Enter".to_owned(),
                url: Some("https://accounts.google.com/o/oauth2/v2/auth".to_owned()),
            },
        )
        .unwrap();
    assert!(matches!(
        scheduler.submit_input(
            &snap.id,
            PromptReplyParams {
                prompt_id: "wrong-id".to_owned(),
                reply: "\n".to_owned(),
                cancelled: false,
            },
        ),
        Err(JobError::InvalidPromptId { .. })
    ));
    assert_eq!(
        scheduler.snapshot(&snap.id).unwrap().unwrap().status,
        JobStatus::WaitingInput
    );

    let resumed = scheduler
        .submit_input(
            &snap.id,
            PromptReplyParams {
                prompt_id: String::new(),
                reply: "\n".to_owned(),
                cancelled: false,
            },
        )
        .unwrap();
    assert_eq!(resumed.status, JobStatus::Running);
    assert!(resumed.pending_prompt.is_none());
    let reply = waiter1.await.unwrap();
    assert_eq!(reply.prompt_id, "drive-1");
    assert!(!reply.cancelled);
}

#[tokio::test]
async fn job_scheduler_cancel_and_orphan_reconciliation() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let scheduler = JobScheduler::new(store.clone(), bus.clone());

    let completed = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ModelDownload,
            label: "Done job".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let _ = scheduler.mark_running(&completed.id).unwrap();
    let _ = scheduler.complete(&completed.id, None).unwrap();

    // 1. Cancellation triggers token
    let job2 = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ModelDownload,
            label: "Download model".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let (_, tok2) = scheduler.mark_running(&job2.id).unwrap();
    let cancelling = scheduler.cancel(&job2.id).unwrap();
    assert_eq!(cancelling.status, JobStatus::Cancelling);
    assert!(tok2.is_cancelled());
    let cancelled = scheduler
        .mark_cancelled(&job2.id, Some("user cancelled".to_owned()))
        .unwrap();
    assert_eq!(cancelled.status, JobStatus::Cancelled);

    // 2. Boot orphan reconciliation fails active jobs but preserves AwaitingApproval & Succeeded
    let orphan = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::VisionAnalyze,
            label: "Tagging".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let _ = scheduler.mark_running(&orphan.id).unwrap();
    let pending_approval = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabTrain,
            label: "Train".to_owned(),
            origin_principal_id: "tok-agent-1".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: true,
        })
        .unwrap();

    let restarted = JobScheduler::new(store, bus);
    let reconciled = restarted.reconcile_orphans_on_boot().unwrap();
    assert_eq!(reconciled, vec![orphan.id.clone()]);
    assert_eq!(
        restarted.snapshot(&orphan.id).unwrap().unwrap().status,
        JobStatus::Failed
    );
    assert_eq!(
        restarted
            .snapshot(&pending_approval.id)
            .unwrap()
            .unwrap()
            .status,
        JobStatus::AwaitingApproval
    );
    assert_eq!(
        restarted.snapshot(&completed.id).unwrap().unwrap().status,
        JobStatus::Succeeded
    );
}

#[test]
fn legacy_untagged_job_json_falls_back_gracefully_and_cancel_reason_persists() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(32);
    let scheduler = JobScheduler::new(store.clone(), bus);

    // Insert historical untagged progress_json, result_json, and payload_json directly
    store
        .with_write(|tx| {
            tx.execute(
                "INSERT INTO jobs (id, kind, label, status, origin_principal_id, created_at, \
                 updated_at, payload_json, progress_json, result_json) \
                 VALUES ('legacy-job-1', 'colabSync', 'Legacy', 'succeeded', 'owner', \
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', \
                 '{\"untagged\":true}', '{\"step\":3}', '{\"ok\":true}')",
                [],
            )
            .map_err(workbench_platform::store::StoreError::from)
        })
        .unwrap();

    let snap = scheduler
        .snapshot(&workbench_contracts::JobId::from("legacy-job-1"))
        .unwrap()
        .expect("legacy job snapshot should load without error");
    assert!(snap.progress.is_none());
    assert!(snap.result.is_none());
    assert!(
        scheduler
            .payload(&workbench_contracts::JobId::from("legacy-job-1"))
            .unwrap()
            .is_none()
    );

    // Rejection reason persists when cancelling an awaitingApproval job
    let pending = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabTrain,
            label: "Needs review".to_owned(),
            origin_principal_id: "tok-1".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: true,
        })
        .unwrap();
    let rejected = scheduler
        .cancel_with_reason(&pending.id, Some("Budget limit exceeded".to_owned()))
        .unwrap();
    assert_eq!(rejected.status, JobStatus::Cancelled);
    assert_eq!(rejected.error.as_deref(), Some("Budget limit exceeded"));
}
