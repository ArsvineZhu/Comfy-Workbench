#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use tempfile::tempdir;
use tokio::net::TcpListener;
use workbench_auth::AuthService;
use workbench_contracts::{AgentCapability, JobStatus, ModelVerifyStatus, Principal};
use workbench_models::{DownloadModelRequest, ModelError, ModelService, SECRET_HF_TOKEN};
use workbench_platform::config::{Manifest, ModelSpec};
use workbench_platform::events::EventBus;
use workbench_platform::files::sha256_bytes;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::network::NetworkHub;
use workbench_platform::secrets::{MemorySecretStore, SecretStore};
use workbench_platform::store::StudioStore;
use workbench_platform::transfer::TransferEngine;

fn repo_manifest() -> Manifest {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    Manifest::from_file(root.join("manifest.toml")).unwrap()
}

#[test]
fn unified_inventory_probes_external_roots_and_caches_remote_catalog() {
    let dir = tempdir().unwrap();
    let models_root = dir.path().join("models");
    let vision_root = dir.path().join("vision");
    let external_root = dir.path().join("external");

    let mut manifest = repo_manifest();
    assert_eq!(manifest.models.len(), 37);
    assert_eq!(manifest.all_vision_models().len(), 4);

    // Put a synthetic model in external_root to verify zero-copy probing + SHA verification
    let payload = b"synthetic-checkpoint-bytes";
    let sha = sha256_bytes(payload);
    let synthetic = ModelSpec {
        id: "test_ckpt".to_owned(),
        dest: "models/checkpoints".to_owned(),
        save_as: "test_ckpt.safetensors".to_owned(),
        source: "hf".to_owned(),
        group: "test".to_owned(),
        stage_tier: None,
        bytes: payload.len() as u64,
        sha256: sha.clone(),
        url: "https://example.invalid/test.safetensors".to_owned(),
        release_asset: String::new(),
    };
    manifest.models.push(synthetic);

    let ext_file = external_root
        .join("checkpoints")
        .join("test_ckpt.safetensors");
    std::fs::create_dir_all(ext_file.parent().unwrap()).unwrap();
    std::fs::write(&ext_file, payload).unwrap();

    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(32);
    let jobs = JobScheduler::new(store.clone(), bus);
    let transfer = TransferEngine::new(NetworkHub::new().unwrap());
    let secrets: Arc<dyn SecretStore> = Arc::new(MemorySecretStore::new());

    let svc = ModelService::new(
        manifest,
        &models_root,
        &vision_root,
        store,
        jobs,
        transfer,
        secrets,
    )
    .with_external_roots(vec![external_root]);

    let all_inv = svc.inventory(None, false).unwrap();
    assert_eq!(all_inv.total, 42); // 37 comfy + 4 vision + 1 synthetic
    assert_eq!(all_inv.ok, 1);
    assert_eq!(all_inv.missing, 41);

    let test_inv = svc.inventory(Some("test"), true).unwrap();
    assert_eq!(test_inv.entries.len(), 1);
    assert_eq!(test_inv.entries[0].status, ModelVerifyStatus::Ok);
    assert_eq!(
        test_inv.entries[0].actual_sha256.as_deref(),
        Some(sha.as_str())
    );
    // Primary models_root stays untouched (zero-copy external probe)
    assert!(
        !models_root
            .join("checkpoints/test_ckpt.safetensors")
            .exists()
    );
    // No host path leaked in serialized DTO
    let json = serde_json::to_string(&test_inv).unwrap();
    assert!(!json.contains("external"));

    // Remote catalog cache round-trip
    svc.save_remote_catalog(
        "colab",
        "session-1",
        &serde_json::json!({ "checkpoints": ["a.safetensors"] }),
    )
    .unwrap();
    let cached = svc
        .load_remote_catalog("colab", "session-1")
        .unwrap()
        .unwrap();
    assert_eq!(cached.payload["checkpoints"][0], "a.safetensors");
}

#[tokio::test]
async fn agent_download_requires_approval_then_streams_and_verifies_sha() {
    let dir = tempdir().unwrap();
    let payload: Vec<u8> = (0_u8..=255).cycle().take(8192).collect();
    let expected_sha = sha256_bytes(&payload);

    let payload_for_srv = payload.clone();
    let app = Router::new().route(
        "/model.bin",
        get(move |headers: HeaderMap| {
            let body = payload_for_srv.clone();
            async move {
                assert_eq!(
                    headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok()),
                    Some("Bearer hf_secret_test")
                );
                (StatusCode::OK, body).into_response()
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut manifest = repo_manifest();
    manifest.models.clear();
    manifest.models.push(ModelSpec {
        id: "tiny_model".to_owned(),
        dest: "models/loras".to_owned(),
        save_as: "tiny.safetensors".to_owned(),
        source: "hf".to_owned(),
        group: "core".to_owned(),
        stage_tier: None,
        bytes: payload.len() as u64,
        sha256: expected_sha.clone(),
        url: format!("http://{addr}/model.bin"),
        release_asset: String::new(),
    });

    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let auth = AuthService::new(store.clone(), bus.clone());
    let jobs = JobScheduler::new(store.clone(), bus);
    let transfer = TransferEngine::new(NetworkHub::new().unwrap());
    let secrets = Arc::new(MemorySecretStore::new());
    secrets.set(SECRET_HF_TOKEN, "hf_secret_test").unwrap();

    let svc = ModelService::new(
        manifest,
        dir.path().join("models"),
        dir.path().join("vision"),
        store,
        jobs.clone(),
        transfer,
        secrets,
    );

    let minted = auth
        .mint_token(
            "Download agent",
            vec![AgentCapability::ComputeControl],
            None,
        )
        .unwrap();
    let agent = auth.verify_token(&minted.token).unwrap();

    let mut req = DownloadModelRequest::new("tiny_model");
    req.use_loopback_client = true;

    // Agent download enters AwaitingApproval
    let snap = svc.enqueue_download(&agent, &req).unwrap();
    assert_eq!(snap.status, JobStatus::AwaitingApproval);

    // Cannot execute before owner approval
    assert!(matches!(
        svc.execute_download_job(&snap.id, &req).await,
        Err(ModelError::Job(_))
    ));

    // Owner approves -> download completes & verifies SHA-256
    jobs.approve(&snap.id).unwrap();
    let result = svc.execute_download_job(&snap.id, &req).await.unwrap();
    assert_eq!(result.sha256, expected_sha);
    assert_eq!(result.bytes, payload.len() as u64);

    let final_snap = jobs.snapshot(&snap.id).unwrap().unwrap();
    assert_eq!(final_snap.status, JobStatus::Succeeded);
    let inv = svc.inventory(Some("core"), true).unwrap();
    assert_eq!(inv.ok, 1);
    assert_eq!(inv.entries[0].status, ModelVerifyStatus::Ok);

    // Owner enqueue skips approval gate directly into Queued
    let owner_snap = svc.enqueue_download(&Principal::Owner, &req).unwrap();
    assert_eq!(owner_snap.status, JobStatus::Queued);

    server.abort();
}

#[tokio::test]
async fn ensure_local_model_auto_downloads_and_deduplicates_concurrent_callers() {
    let dir = tempfile::TempDir::new().unwrap();
    let payload: Vec<u8> = (0_u32..4096).map(|i| (i % 239) as u8).collect();
    let expected_sha = {
        let tmp = dir.path().join("vision_expected.bin");
        std::fs::write(&tmp, &payload).unwrap();
        workbench_platform::files::sha256_file(&tmp).unwrap()
    };

    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let payload_arc = Arc::new(payload.clone());
    let hits_clone = Arc::clone(&hits);
    let app = Router::new().route(
        "/wm.onnx",
        get(move || {
            let body = Arc::clone(&payload_arc);
            let hits = Arc::clone(&hits_clone);
            async move {
                hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                (StatusCode::OK, (*body).clone())
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let mut manifest = repo_manifest();
    manifest.vision_models.insert(
        "watermark_detector".to_owned(),
        workbench_platform::config::VisionModelSpec {
            id: "watermark_detector".to_owned(),
            name: "Watermark Detector".to_owned(),
            path: "watermark/yolo11.onnx".to_owned(),
            url: format!("http://{addr}/wm.onnx"),
            size_bytes: Some(payload.len() as u64),
            sha256: Some(expected_sha),
            license: None,
        },
    );

    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let jobs = JobScheduler::new(store.clone(), bus);
    let transfer = TransferEngine::new(NetworkHub::new().unwrap());
    let svc = ModelService::new(
        manifest,
        dir.path().join("models"),
        dir.path().join("vision"),
        store,
        jobs,
        transfer,
        Arc::new(MemorySecretStore::new()),
    );

    let cancel = tokio_util::sync::CancellationToken::new();
    let (p1, p2) = tokio::join!(
        svc.ensure_local_model("watermark_detector", cancel.clone()),
        svc.ensure_local_model("watermark_detector", cancel),
    );
    let p1 = p1.unwrap();
    let p2 = p2.unwrap();
    assert_eq!(p1, p2);
    assert!(p1.is_file());
    assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);

    server.abort();
}
