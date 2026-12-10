#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tempfile::tempdir;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, CreateGrantRequest, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, MediaPolicy, Principal, ResourceKind, SubmitGenerationRequest,
};
use workbench_generation::{
    ComfyTarget, GenerationError, GenerationService, validate_loopback_url,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::store::{StoreError, StudioStore, params};

fn minimal_workflow() -> Value {
    json!({
        "nodes": [
            {
                "id": 1,
                "type": "CLIPTextEncode",
                "title": "Positive",
                "inputs": [{ "name": "clip", "type": "CLIP", "link": null }],
                "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [1] }],
                "widgets_values": [""]
            },
            {
                "id": 2,
                "type": "CLIPTextEncode",
                "title": "Negative",
                "inputs": [{ "name": "clip", "type": "CLIP", "link": null }],
                "outputs": [{ "name": "CONDITIONING", "type": "CONDITIONING", "links": [2] }],
                "widgets_values": [""]
            },
            {
                "id": 3,
                "type": "KSampler",
                "inputs": [
                    { "name": "positive", "type": "CONDITIONING", "link": 1 },
                    { "name": "negative", "type": "CONDITIONING", "link": 2 }
                ],
                "outputs": [],
                "widgets_values": [1234, "fixed", 20, 7.0, "euler", "normal", 1.0]
            }
        ],
        "links": [
            [1, 1, 0, 3, 0, "CONDITIONING"],
            [2, 2, 0, 3, 1, "CONDITIONING"]
        ]
    })
}

struct TestHarness {
    _dir: tempfile::TempDir,
    store: StudioStore,
    auth: AuthService,
    jobs: JobScheduler,
    gen_svc: GenerationService,
}

fn new_harness() -> TestHarness {
    let dir = tempdir().unwrap();
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let auth = AuthService::new(store.clone(), bus.clone());
    let signer = MediaUrlSigner::new_random().unwrap();
    let assets = AssetService::new(
        dir.path(),
        store.clone(),
        auth.clone(),
        bus.clone(),
        signer.clone(),
    );
    let jobs = JobScheduler::new(store.clone(), bus.clone());
    let gen_svc = GenerationService::new(
        store.clone(),
        auth.clone(),
        assets,
        jobs.clone(),
        bus,
        signer,
        NetworkHub::new().unwrap(),
    );
    TestHarness {
        _dir: dir,
        store,
        auth,
        jobs,
        gen_svc,
    }
}

#[test]
fn agent_list_runs_applies_grant_filter_before_limit() {
    let h = new_harness();
    let minted = h
        .auth
        .mint_token("agent-limit", vec![AgentCapability::RunRead], None)
        .unwrap();
    let agent = h.auth.verify_token(&minted.token).unwrap();

    h.store
        .with_write(|tx| {
            for (idx, sub_id) in ["run-oldest", "run-new-1", "run-new-2", "run-new-3"]
                .iter()
                .enumerate()
            {
                let ts = format!("2026-01-01T00:00:0{idx}Z");
                tx.execute(
                    "INSERT INTO runs (submission_id, instance_kind, instance_name, instance_url, \
                     workflow_id, state, title, positive, negative, params_json, created_at, updated_at) \
                     VALUES (?1, 'local', 'Local', 'http://127.0.0.1:8188', 'mock.json', 'succeeded', \
                             ?1, '', '', '{}', ?2, ?2)",
                    params![sub_id, ts],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, StoreError>(())
        })
        .unwrap();

    h.auth
        .grant_resource(CreateGrantRequest {
            token_id: minted.summary.id,
            resource_kind: ResourceKind::Run,
            resource_id: "run-oldest".to_owned(),
            access_level: AccessLevel::Read,
            media_policy: MediaPolicy::MetadataOnly,
            expires_at: None,
        })
        .unwrap();

    let visible = h.gen_svc.list_runs(&agent, 2).unwrap();
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].submission_id, "run-oldest");
}

#[test]
fn duplicate_request_id_is_idempotent_without_extra_job() {
    let h = new_harness();
    let target = ComfyTarget {
        kind: "local".to_owned(),
        name: "Mock ComfyUI".to_owned(),
        url: "http://127.0.0.1:8188".to_owned(),
    };
    let req = SubmitGenerationRequest {
        request_id: Some("idem-req-1".to_owned()),
        workflow_name: "mock.json".to_owned(),
        title: Some("Idempotent Test".to_owned()),
        collection_id: None,
        scene_id: None,
        positive: "1girl".to_owned(),
        negative: "lowres".to_owned(),
        overrides: BTreeMap::new(),
        input_assets: BTreeMap::new(),
        random_seed: false,
        seed: Some(42),
        batch_size: Some(1),
        instance_url: None,
    };

    let (batch1, job1) = h
        .gen_svc
        .submit_single(
            &Principal::Owner,
            target.clone(),
            minimal_workflow(),
            req.clone(),
        )
        .unwrap();
    let (batch2, job2) = h
        .gen_svc
        .submit_single(&Principal::Owner, target, minimal_workflow(), req)
        .unwrap();

    assert_eq!(batch1.id, batch2.id);
    assert_eq!(job1.id, job2.id);
    assert_eq!(h.jobs.list(20).unwrap().len(), 1);
}

#[test]
fn validate_loopback_url_rejects_ssrf_smuggling_components() {
    assert_eq!(
        validate_loopback_url("http://127.0.0.1:8188/").unwrap(),
        "http://127.0.0.1:8188"
    );
    assert_eq!(
        validate_loopback_url("http://[::1]:8188/").unwrap(),
        "http://[::1]:8188"
    );
    for bad in [
        "http://user@127.0.0.1:8188",
        "http://:secret@127.0.0.1:8188",
        "http://127.0.0.1:8188/arbitrary/path#",
        "http://127.0.0.1:8188/arbitrary?",
        "http://127.0.0.1:8188?query=1",
        "http://127.0.0.1:8188#frag",
        "http://127.0.0.1:8188/nested",
        "http://127.0.0.1",
    ] {
        assert!(
            matches!(
                validate_loopback_url(bad),
                Err(GenerationError::InvalidInstanceUrl(_, _))
            ),
            "expected InvalidInstanceUrl for {bad}"
        );
    }
}

#[test]
fn cancel_batch_enforces_originator_without_active_job_and_false_when_finished() {
    let h = new_harness();
    let target = ComfyTarget {
        kind: "local".to_owned(),
        name: "Local".to_owned(),
        url: "http://127.0.0.1:8188".to_owned(),
    };
    let col_id = "col-cancel-test".to_owned();
    let minted_a = h
        .auth
        .mint_token("agent-a", vec![AgentCapability::RunSubmit], None)
        .unwrap();
    let minted_b = h
        .auth
        .mint_token("agent-b", vec![AgentCapability::RunSubmit], None)
        .unwrap();
    for tid in [&minted_a.summary.id, &minted_b.summary.id] {
        h.auth
            .grant_resource(CreateGrantRequest {
                token_id: tid.clone(),
                resource_kind: ResourceKind::Collection,
                resource_id: col_id.clone(),
                access_level: AccessLevel::Run,
                media_policy: MediaPolicy::MetadataOnly,
                expires_at: None,
            })
            .unwrap();
    }
    let agent_a = h.auth.verify_token(&minted_a.token).unwrap();
    let agent_b = h.auth.verify_token(&minted_b.token).unwrap();

    let req = SubmitGenerationRequest {
        request_id: Some("batch-origin-1".to_owned()),
        workflow_name: "mock.json".to_owned(),
        title: Some("Origin Test".to_owned()),
        collection_id: Some(col_id),
        scene_id: None,
        positive: "1girl".to_owned(),
        negative: String::new(),
        overrides: BTreeMap::new(),
        input_assets: BTreeMap::new(),
        random_seed: false,
        seed: Some(7),
        batch_size: Some(1),
        instance_url: None,
    };
    let (batch, job) = h
        .gen_svc
        .submit_single(&agent_a, target.clone(), minimal_workflow(), req)
        .unwrap();

    // Complete the job while leaving batch_items queued so active_job would be absent.
    let _ = h.jobs.mark_running(&job.id).unwrap();
    let _ = h.jobs.complete(&job.id, None).unwrap();

    // Non-originator Agent B must still be rejected with Forbidden even when active_job is terminal.
    assert!(matches!(
        h.gen_svc.cancel_batch(&agent_b, &batch.id),
        Err(GenerationError::Auth(AuthError::Forbidden(_)))
    ));

    // Mark batch_items completed as well; Owner cancel_batch must report cancelled: false.
    h.store
        .with_write(|tx| {
            tx.execute(
                "UPDATE batch_items SET status = 'completed' WHERE batch_id = ?1",
                params![&batch.id],
            )
            .map_err(StoreError::from)
        })
        .unwrap();
    let owner_cancel = h
        .gen_svc
        .cancel_batch(&Principal::Owner, &batch.id)
        .unwrap();
    assert!(!owner_cancel.cancelled);
    assert!(owner_cancel.job.is_none());

    // Standalone request_id idempotency must not leak Owner's batch to an ungranted Agent.
    let owner_req = SubmitGenerationRequest {
        request_id: Some("standalone-owner-req".to_owned()),
        workflow_name: "mock.json".to_owned(),
        title: Some("Owner Only".to_owned()),
        collection_id: None,
        scene_id: None,
        positive: "1girl".to_owned(),
        negative: String::new(),
        overrides: BTreeMap::new(),
        input_assets: BTreeMap::new(),
        random_seed: false,
        seed: Some(9),
        batch_size: Some(1),
        instance_url: None,
    };
    let _ = h
        .gen_svc
        .submit_single(
            &Principal::Owner,
            target.clone(),
            minimal_workflow(),
            owner_req.clone(),
        )
        .unwrap();
    assert!(matches!(
        h.gen_svc
            .submit_single(&agent_b, target, minimal_workflow(), owner_req),
        Err(GenerationError::Auth(
            AuthError::GrantRequired(_) | AuthError::Forbidden(_)
        ))
    ));
}
