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
        .mark_cancelled(&job2.id, Some("user cancelled"))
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
fn corrupt_job_json_returns_error_and_cancel_reason_persists() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(32);
    let scheduler = JobScheduler::new(store.clone(), bus);

    // Corrupt untagged progress_json/result_json/payload_json must fail loudly rather than silently dropping data
    store
        .with_write(|tx| {
            tx.execute(
                "INSERT INTO jobs (id, kind, label, status, origin_principal_id, created_at, \
                 updated_at, payload_json, progress_json, result_json) \
                 VALUES ('bad-job-1', 'colabSync', 'Bad', 'succeeded', 'owner', \
                 '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', \
                 '{\"untagged\":true}', '{\"step\":3}', '{\"ok\":true}')",
                [],
            )
            .map_err(workbench_platform::store::StoreError::from)
        })
        .unwrap();

    assert!(matches!(
        scheduler.snapshot(&workbench_contracts::JobId::from("bad-job-1")),
        Err(JobError::Store(
            workbench_platform::store::StoreError::InvalidData(_)
        ))
    ));
    assert!(matches!(
        scheduler.payload(&workbench_contracts::JobId::from("bad-job-1")),
        Err(JobError::Store(
            workbench_platform::store::StoreError::InvalidData(_)
        ))
    ));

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

#[tokio::test]
async fn event_bus_replay_since_recovers_after_broadcast_lag() {
    let bus = EventBus::new(16);
    let mut rx = bus.subscribe_raw();

    for i in 0..25_u32 {
        bus.publish(
            None,
            Sensitivity::Public,
            DomainEvent::InstanceStatusChanged {
                active_url: Some(format!("http://127.0.0.1:{}", 8188 + i)),
                online: true,
            },
        );
    }

    // Receiver lagged behind the 16-slot broadcast channel, while replay ring retains all 25 events.
    assert!(matches!(
        rx.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))
    ));
    let replayed = bus.replay_since(3);
    let ids: Vec<u64> = replayed.iter().map(|e| e.id).collect();
    let expected: Vec<u64> = (4..=25).collect();
    assert_eq!(ids, expected);
    assert_eq!(bus.latest_id(), 25);
}

#[tokio::test]
async fn event_bus_concurrent_publish_maintains_strict_id_order() {
    let bus = EventBus::new(256);
    assert_eq!(bus.latest_id(), 0);
    let mut rx = bus.subscribe_raw();

    let mut handles = Vec::new();
    for t in 0..4_u32 {
        let b = bus.clone();
        handles.push(std::thread::spawn(move || {
            for i in 0..30_u32 {
                b.publish(
                    None,
                    Sensitivity::Public,
                    DomainEvent::InstanceStatusChanged {
                        active_url: Some(format!("http://127.0.0.1:{}", 8000 + t * 100 + i)),
                        online: true,
                    },
                );
            }
        }));
    }
    for h in handles {
        h.join().unwrap();
    }

    assert_eq!(bus.latest_id(), 120);
    let replay_ids: Vec<u64> = bus.replay_since(0).into_iter().map(|e| e.id).collect();
    let expected: Vec<u64> = (1..=120).collect();
    assert_eq!(replay_ids, expected);
    let mut rx_ids = Vec::with_capacity(120);
    while let Ok(ev) = rx.try_recv() {
        rx_ids.push(ev.id);
    }
    assert_eq!(rx_ids, expected);
}

#[test]
fn job_scheduler_preserves_cancel_reason_terminal_state_and_log_order() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let scheduler = JobScheduler::new(store, bus);

    let snap = scheduler
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabSync,
            label: "Reason test".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: false,
        })
        .unwrap();
    let (_, tok) = scheduler.mark_running(&snap.id).unwrap();

    // Concurrent append_log calls allocate contiguous sequences without PK collisions.
    let mut log_threads = Vec::new();
    for worker in 0..4_u32 {
        let sched = scheduler.clone();
        let jid = snap.id.clone();
        log_threads.push(std::thread::spawn(move || {
            for step in 0..10_u32 {
                sched
                    .append_log(&jid, "info", &format!("w{worker}:{step}"))
                    .unwrap();
            }
        }));
    }
    for h in log_threads {
        h.join().unwrap();
    }
    let seqs: Vec<i64> = scheduler
        .logs_since(&snap.id, 1)
        .unwrap()
        .into_iter()
        .map(|l| l.seq)
        .collect();
    assert_eq!(seqs, (1..=40).collect::<Vec<_>>());

    // Cancel with reason -> mark_cancelled(None) preserves reason; later fail/complete cannot overwrite.
    let cancelling = scheduler
        .cancel_with_reason(&snap.id, Some("Budget exceeded".to_owned()))
        .unwrap();
    assert_eq!(cancelling.status, JobStatus::Cancelling);
    assert!(tok.is_cancelled());
    let cancelled = scheduler.mark_cancelled(&snap.id, None).unwrap();
    assert_eq!(cancelled.status, JobStatus::Cancelled);
    assert_eq!(cancelled.error.as_deref(), Some("Budget exceeded"));

    let after_fail = scheduler.fail(&snap.id, "late error").unwrap();
    assert_eq!(after_fail.status, JobStatus::Cancelled);
    assert_eq!(after_fail.error.as_deref(), Some("Budget exceeded"));
    let after_complete = scheduler.complete(&snap.id, None).unwrap();
    assert_eq!(after_complete.status, JobStatus::Cancelled);
}
