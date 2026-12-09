#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tempfile::tempdir;
use tokio::sync::broadcast;
use workbench_assets::{AssetError, AssetService};
use workbench_auth::{
    AuthError, AuthGrantChecker, AuthService, CreateGrantRequest, MediaUrlSigner,
};
use workbench_contracts::{
    AccessLevel, AgentCapability, DomainEvent, ErrorCode, JobStatus, MediaPolicy, Principal,
    ResourceKind, SubmitGenerationRequest,
};
use workbench_generation::{
    ComfyTarget, GenerationError, GenerationService, preview_method_from_system_stats,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::store::{StoreError, StudioStore, params};

use common::{MockComfyState, make_png, minimal_litegraph_workflow, spawn_mock_comfy};

struct TestHarness {
    _dir: tempfile::TempDir,
    store: StudioStore,
    bus: EventBus,
    auth: AuthService,
    assets: AssetService,
    jobs: JobScheduler,
    gen_svc: GenerationService,
}

fn new_harness() -> TestHarness {
    let dir = tempdir().unwrap();
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(128);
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
        assets.clone(),
        jobs.clone(),
        bus.clone(),
        signer,
        NetworkHub::new().unwrap(),
    );
    TestHarness {
        _dir: dir,
        store,
        bus,
        auth,
        assets,
        jobs,
        gen_svc,
    }
}

fn assert_owner_live_events(owner_rx: &mut broadcast::Receiver<workbench_contracts::TaggedEvent>) {
    let (mut saw_progress, mut saw_preview) = (false, false);
    while let Ok(ev) = owner_rx.try_recv() {
        match ev.event {
            DomainEvent::ComfyProgress {
                value: 10,
                max: 20,
                node_id,
                ..
            } => {
                assert_eq!(node_id.as_deref(), Some("3"));
                saw_progress = true;
            }
            DomainEvent::ComfyPreview {
                node_id,
                mime_type,
                data_url,
                ..
            } => {
                assert_eq!(node_id.as_deref(), Some("3"));
                assert_eq!(mime_type, "image/png");
                assert!(data_url.starts_with("data:image/png;base64,"));
                saw_preview = true;
            }
            _ => {}
        }
    }
    assert!(saw_progress);
    assert!(saw_preview);
}

fn assert_agent_privacy(
    h: &TestHarness,
    agent: &Principal,
    token_id: &str,
    sha_final: &str,
    img_base: &[u8],
) {
    let err = h.gen_svc.get_run(agent, "run-e2e-1").unwrap_err();
    assert_eq!(err.to_api_error().code, ErrorCode::GrantRequired);
    assert!(matches!(
        err,
        GenerationError::Auth(AuthError::GrantRequired(_))
    ));

    h.assets
        .set_nsfw_verdict(sha_final, true, "explicit", 0.99, "pixai")
        .unwrap();
    h.auth
        .grant_resource(CreateGrantRequest {
            token_id: token_id.to_owned(),
            resource_kind: ResourceKind::Run,
            resource_id: "run-e2e-1".to_owned(),
            access_level: AccessLevel::Read,
            media_policy: MediaPolicy::SafeImagesOnly,
            expires_at: None,
        })
        .unwrap();

    let agent_run = h.gen_svc.get_run(agent, "run-e2e-1").unwrap();
    assert!(agent_run.redacted);
    assert!(!agent_run.outputs[0].redacted);
    assert!(agent_run.outputs[0].media_url.is_some());
    assert!(agent_run.outputs[1].redacted);
    assert!(agent_run.outputs[1].media_url.is_none());

    let (safe_bytes, _) = h
        .gen_svc
        .download_run_output(agent, "run-e2e-1", 0)
        .unwrap();
    assert_eq!(safe_bytes, img_base);
    assert!(matches!(
        h.gen_svc.download_run_output(agent, "run-e2e-1", 1),
        Err(GenerationError::Asset(AssetError::MediaRedacted {
            is_nsfw: true,
            ..
        }))
    ));
}

#[test]
fn preview_method_is_hardware_aware() {
    assert_eq!(
        preview_method_from_system_stats(&json!({ "devices": [{ "type": "cpu" }] })),
        "latent2rgb"
    );
    assert_eq!(
        preview_method_from_system_stats(&json!({ "devices": [{ "type": "cuda" }] })),
        "taesd"
    );
}

#[tokio::test]
async fn end_to_end_submit_ws_preview_archive_and_agent_redaction() {
    let img_base = make_png(32, 32, [20, 80, 200, 255]);
    let img_final = make_png(32, 32, [220, 40, 90, 255]);
    let img_preview = make_png(16, 16, [100, 200, 50, 255]);

    let images = HashMap::from([
        ("out_base.png".to_owned(), img_base.clone()),
        ("out_final.png".to_owned(), img_final),
        ("preview.png".to_owned(), img_preview),
    ]);
    let (ws_tx, _) = broadcast::channel(32);
    let mock_state = MockComfyState {
        is_gpu: true,
        preview_method_seen: Arc::new(Mutex::new(None)),
        feature_flags_seen: Arc::new(Mutex::new(false)),
        ws_tx,
        history: Arc::new(Mutex::new(HashMap::new())),
        images: Arc::new(images),
    };
    let (base_url, server_handle) = spawn_mock_comfy(mock_state.clone()).await;
    let h = new_harness();

    let mut owner_rx = h.bus.subscribe_raw();
    let minted = h
        .auth
        .mint_token(
            "Viewer agent",
            vec![AgentCapability::RunRead, AgentCapability::AssetRead],
            None,
        )
        .unwrap();
    let agent = h.auth.verify_token(&minted.token).unwrap();

    let (batch, job) = h
        .gen_svc
        .submit_single(
            &Principal::Owner,
            ComfyTarget {
                kind: "local".to_owned(),
                name: "Mock ComfyUI".to_owned(),
                url: base_url.clone(),
            },
            minimal_litegraph_workflow(),
            SubmitGenerationRequest {
                request_id: Some("run-e2e-1".to_owned()),
                workflow_name: "mock.json".to_owned(),
                title: Some("Sunset portrait".to_owned()),
                collection_id: None,
                scene_id: None,
                positive: "1girl, sunset".to_owned(),
                negative: "lowres".to_owned(),
                overrides: BTreeMap::new(),
                input_assets: BTreeMap::new(),
                random_seed: false,
                seed: Some(777),
                batch_size: Some(1),
                instance_url: Some(base_url),
            },
        )
        .unwrap();
    let mut agent_rx = h.bus.subscribe_for(
        agent.clone(),
        Arc::new(AuthGrantChecker::new(h.auth.clone())),
    );

    let started = Instant::now();
    let runs = h
        .gen_svc
        .execute_batch_job(&job.id, &batch.id)
        .await
        .unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].outputs.len(), 2);
    assert_eq!(
        *mock_state.preview_method_seen.lock().unwrap(),
        Some("taesd".to_owned())
    );
    assert!(*mock_state.feature_flags_seen.lock().unwrap());
    assert_eq!(
        h.jobs.snapshot(&job.id).unwrap().unwrap().status,
        JobStatus::Succeeded
    );
    assert_owner_live_events(&mut owner_rx);
    while let Ok(ev) = agent_rx.try_recv() {
        assert!(!matches!(ev.event, DomainEvent::ComfyPreview { .. }));
    }

    let sha_final = runs[0].outputs[1].asset_sha256.as_ref().unwrap();
    assert_agent_privacy(&h, &agent, &minted.summary.id, sha_final, &img_base);
    server_handle.abort();
}

#[tokio::test]
async fn startup_reconciliation_recovers_history_and_fails_missing_runs() {
    let img_recovered = make_png(24, 24, [15, 190, 120, 255]);
    let images = HashMap::from([
        ("recovered.png".to_owned(), img_recovered.clone()),
        ("preview.png".to_owned(), img_recovered.clone()),
    ]);
    let history = HashMap::from([(
        "run-armed-recovered".to_owned(),
        json!({
            "outputs": {
                "9": { "images": [{ "filename": "recovered.png", "subfolder": "", "type": "output" }] }
            }
        }),
    )]);

    let (ws_tx, _) = broadcast::channel(8);
    let mock_state = MockComfyState {
        is_gpu: false,
        preview_method_seen: Arc::new(Mutex::new(None)),
        feature_flags_seen: Arc::new(Mutex::new(false)),
        ws_tx,
        history: Arc::new(Mutex::new(history)),
        images: Arc::new(images),
    };
    let (base_url, server_handle) = spawn_mock_comfy(mock_state).await;
    let h = new_harness();

    h.store
        .with_write(|tx| {
            for id in ["run-armed-recovered", "run-armed-lost"] {
                tx.execute(
                    "INSERT INTO runs (submission_id, instance_kind, instance_name, instance_url, \
                     workflow_id, state, title, positive, negative, documents_json, params_json, raw_json, created_at, updated_at) \
                     VALUES (?1, 'local', 'Mock', ?2, 'wf.json', 'submitting', 'T', '', '', '{}', '{}', '{}', \
                             '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                    params![id, &base_url],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, StoreError>(())
        })
        .unwrap();

    let reconciled = h.gen_svc.reconcile_on_startup().await.unwrap();
    assert_eq!(reconciled.len(), 2);

    let recovered = h
        .gen_svc
        .get_run(&Principal::Owner, "run-armed-recovered")
        .unwrap();
    assert_eq!(recovered.summary.state, "succeeded");
    assert_eq!(recovered.outputs.len(), 1);
    let (bytes, _) = h
        .gen_svc
        .download_run_output(&Principal::Owner, "run-armed-recovered", 0)
        .unwrap();
    assert_eq!(bytes, img_recovered);

    let lost = h
        .gen_svc
        .get_run(&Principal::Owner, "run-armed-lost")
        .unwrap();
    assert_eq!(lost.summary.state, "failed");
    server_handle.abort();
}

#[tokio::test]
async fn run_detail_hydrates_dimensions_nsfw_and_stage_and_reconciles_stale_batches() {
    let h = new_harness();
    let img = make_png(768, 1368, [40, 80, 120, 255]);
    let summary = h.assets.import_bytes(&img).unwrap();
    h.assets
        .set_nsfw_verdict(&summary.sha256, true, "explicit", 0.91, "pixai")
        .unwrap();

    h.store
        .with_write(|tx| {
            tx.execute(
                "INSERT INTO runs (submission_id, instance_kind, instance_name, instance_url, \
                 workflow_id, state, title, positive, negative, documents_json, params_json, raw_json, created_at, updated_at) \
                 VALUES ('run-hydrated', 'local', 'Local', 'http://127.0.0.1:8188', 'DemoWf', 'succeeded', \
                         'T', '1girl', '', '{}', '{}', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO run_outputs (run_id, position, node_execution_id, image_type, filename, subfolder, stage, asset_sha256, instance_url) \
                 VALUES ('run-hydrated', 0, '9', 'output', 'final.png', '', 'final', ?1, 'http://127.0.0.1:8188')",
                params![&summary.sha256],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO run_outputs (run_id, position, node_execution_id, image_type, filename, subfolder, stage, asset_sha256, instance_url) \
                 VALUES ('run-hydrated', 1, '12', 'temp', 'pose.png', '', 'pose', ?1, 'http://127.0.0.1:8188')",
                params![&summary.sha256],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO batches (id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at) \
                 VALUES ('single-stale', 'single', '', 'Single', 'local', 'Local', 'http://127.0.0.1:8188', \
                         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO batch_items (id, batch_id, position, scene_id, title, workflow_name, request_json, status) \
                 VALUES ('single-stale', 'single-stale', 0, '', 'Single', 'DemoWf', '{}', 'running')",
                [],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO batches (id, kind, collection_id, title, instance_kind, instance_name, instance_url, created_at, updated_at) \
                 VALUES ('col-batch', 'collection', 'col-1', 'Batch', 'local', 'Local', 'http://127.0.0.1:8188', \
                         '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')",
                [],
            )
            .map_err(StoreError::from)?;
            tx.execute(
                "INSERT INTO batch_items (id, batch_id, position, scene_id, title, workflow_name, request_json, status) \
                 VALUES ('col-item-1', 'col-batch', 0, 'sc-1', 'S1', 'DemoWf', '{}', 'running')",
                [],
            )
            .map_err(StoreError::from)?;
            Ok::<_, StoreError>(())
        })
        .unwrap();

    let detail = h
        .gen_svc
        .get_run(&Principal::Owner, "run-hydrated")
        .unwrap();
    assert_eq!(detail.outputs.len(), 2);
    assert_eq!(detail.outputs[0].stage, "final");
    assert_eq!(detail.outputs[0].width, Some(768));
    assert_eq!(detail.outputs[0].height, Some(1368));
    assert_eq!(detail.outputs[0].size_bytes, Some(summary.size_bytes));
    assert!(detail.outputs[0].nsfw.as_ref().is_some_and(|v| v.is_nsfw));
    assert!(
        detail.outputs[0]
            .media_url
            .as_deref()
            .is_some_and(|u| u.starts_with("/api/media/blob/"))
    );
    assert!(
        detail.outputs[0]
            .thumb_url
            .as_deref()
            .is_some_and(|u| u.starts_with("/api/media/thumb/"))
    );
    assert_eq!(detail.outputs[1].stage, "pose");
    assert!(detail.outputs[1].nsfw.is_none());

    let _ = h.gen_svc.reconcile_on_startup().await.unwrap();
    let current = h.gen_svc.current_batch(&Principal::Owner).unwrap().unwrap();
    assert_eq!(current.id, "single-stale");
    assert_eq!(current.items[0].status, "cancelled");
}

#[tokio::test]
async fn batch_size_2_injects_override_and_persists_full_run_params_snapshot() {
    let img_base = make_png(32, 32, [20, 80, 200, 255]);
    let img_final_1 = make_png(32, 32, [220, 40, 90, 255]);
    let img_final_2 = make_png(32, 32, [40, 210, 130, 255]);
    let img_preview = make_png(16, 16, [100, 200, 50, 255]);
    let images = HashMap::from([
        ("out_base.png".to_owned(), img_base),
        ("out_final.png".to_owned(), img_final_1),
        ("out_final_2.png".to_owned(), img_final_2),
        ("preview.png".to_owned(), img_preview),
    ]);
    let (ws_tx, _) = broadcast::channel(32);
    let mock_state = MockComfyState {
        is_gpu: true,
        preview_method_seen: Arc::new(Mutex::new(None)),
        feature_flags_seen: Arc::new(Mutex::new(false)),
        ws_tx,
        history: Arc::new(Mutex::new(HashMap::new())),
        images: Arc::new(images),
    };
    let (base_url, server_handle) = spawn_mock_comfy(mock_state.clone()).await;
    let h = new_harness();

    let mut wf = minimal_litegraph_workflow();
    wf["nodes"].as_array_mut().unwrap().push(json!({
        "id": 4,
        "type": "EmptyLatentImage",
        "mode": 0,
        "inputs": [],
        "outputs": [{ "name": "LATENT", "type": "LATENT", "links": [] }],
        "widgets_values": [832, 1216, 1]
    }));

    let (batch, job) = h
        .gen_svc
        .submit_single_with_meta(
            &Principal::Owner,
            ComfyTarget {
                kind: "local".to_owned(),
                name: "Mock ComfyUI".to_owned(),
                url: base_url,
            },
            wf,
            SubmitGenerationRequest {
                request_id: Some("run-batch-2".to_owned()),
                workflow_name: "mock.json".to_owned(),
                title: Some("Batch 2 test".to_owned()),
                collection_id: Some("11111111-1111-1111-1111-111111111111".to_owned()),
                scene_id: Some("22222222-2222-2222-2222-222222222222".to_owned()),
                positive: "1girl".to_owned(),
                negative: "lowres".to_owned(),
                overrides: BTreeMap::new(),
                input_assets: BTreeMap::new(),
                random_seed: true,
                seed: Some(4242),
                batch_size: Some(2),
                instance_url: None,
            },
            workbench_generation::SubmissionMeta {
                collection_title: Some("My Collection".to_owned()),
                scene_title: Some("Scene Two".to_owned()),
            },
        )
        .unwrap();

    let runs = h
        .gen_svc
        .execute_batch_job(&job.id, &batch.id)
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);
    let detail = &runs[0];
    let final_outputs: Vec<_> = detail
        .outputs
        .iter()
        .filter(|o| o.stage == "final")
        .collect();
    assert_eq!(final_outputs.len(), 2);
    assert_ne!(final_outputs[0].asset_sha256, final_outputs[1].asset_sha256);

    let submitted_prompt = mock_state
        .history
        .lock()
        .unwrap()
        .get("run-batch-2")
        .and_then(|e| e["prompt"][2].as_object().cloned())
        .unwrap();
    assert_eq!(submitted_prompt["4"]["inputs"]["batch_size"], json!(2));

    assert_eq!(detail.params["batchSize"], json!(2));
    assert_eq!(detail.params["seedUsed"], json!(4242));
    assert_eq!(detail.params["promptId"], json!("run-batch-2"));
    assert_eq!(detail.params["collectionTitle"], json!("My Collection"));
    assert_eq!(detail.params["sceneTitle"], json!("Scene Two"));
    assert!(detail.params["durationMs"].as_u64().is_some());
    assert_eq!(detail.params["summary"]["width"], json!(832));
    assert_eq!(detail.params["summary"]["height"], json!(1216));
    assert_eq!(detail.params["summary"]["steps"], json!(20));
    assert_eq!(detail.params["summary"]["cfg"], json!(7.0));
    assert_eq!(detail.params["summary"]["sampler"], json!("euler"));
    assert_eq!(detail.params["summary"]["scheduler"], json!("normal"));

    server_handle.abort();
}
