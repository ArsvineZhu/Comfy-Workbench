#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use reqwest::Client;
use tempfile::tempdir;
use tokio::net::TcpListener;
use uuid::Uuid;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AccessLevel, AgentCapability, ComputeStatusSummary, CreateGrantPayload, JobStatus, MediaPolicy,
    MintTokenRequest, MintTokenResponse, ResourceKind,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::store::{StoreError, params};
use workbench_workflows::{CollectionShared, ModelBinding, PromptCollection};

const TEST_OWNER_TOKEN: &str = "owner-secret-token-for-wave1-parity-999999";

const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

struct TestServer {
    _dir: tempfile::TempDir,
    base_url: String,
    client: Client,
}

async fn spawn_test_server_with_services() -> (TestServer, Arc<AppServices>) {
    let dir = tempdir().unwrap();
    let cfg = CoreBootstrapConfig {
        data_dir: dir.path().to_path_buf(),
        in_memory_db: true,
        ..Default::default()
    };
    let services = AppServices::boot(cfg).unwrap();
    let app = build_router(Arc::clone(&services), ApiConfig::new(TEST_OWNER_TOKEN));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = Client::builder().no_proxy().build().unwrap();
    (
        TestServer {
            _dir: dir,
            base_url: format!("http://{addr}"),
            client,
        },
        services,
    )
}

async fn spawn_test_server() -> TestServer {
    spawn_test_server_with_services().await.0
}

async fn mint_agent(srv: &TestServer, name: &str, caps: Vec<AgentCapability>) -> MintTokenResponse {
    srv.client
        .post(format!("{}/api/auth/tokens", srv.base_url))
        .header("authorization", format!("Bearer {TEST_OWNER_TOKEN}"))
        .json(&MintTokenRequest {
            name: name.to_owned(),
            capabilities: caps,
            expires_at: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn cors_preflight_allows_patch_and_cache_control() {
    let srv = spawn_test_server().await;
    let resp = srv
        .client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/api/events", srv.base_url),
        )
        .header("origin", "http://tauri.localhost")
        .header("access-control-request-method", "PATCH")
        .header(
            "access-control-request-headers",
            "authorization, cache-control",
        )
        .send()
        .await
        .unwrap();
    assert!(resp.status().is_success());
    let allow_methods = resp
        .headers()
        .get("access-control-allow-methods")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_uppercase();
    assert!(allow_methods.contains("PATCH"));
    let allow_headers = resp
        .headers()
        .get("access-control-allow-headers")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    assert!(allow_headers.contains("cache-control"));
}

#[tokio::test]
async fn fonts_and_collections_bundle_export_import() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let fonts: serde_json::Value = srv
        .client
        .get(format!("{}/api/system/fonts", srv.base_url))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(fonts["fonts"].is_array());

    let cid = Uuid::new_v4().to_string();
    let col = PromptCollection {
        kind: "prompt-ide.collection".to_owned(),
        schema_version: 2,
        id: cid.clone(),
        title: "Bundle Source".to_owned(),
        base_preset_id: None,
        workflow_name: None,
        model_binding: ModelBinding::default(),
        workflow_params: None,
        shared: CollectionShared::default(),
        active_scene_id: None,
        scene_folders: None,
        scenes: Vec::new(),
        lint_enabled: true,
        default_scene_sections: Vec::new(),
    };
    let created = srv
        .client
        .post(format!("{}/api/studio/collections", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&col)
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), 200);

    let bundle: serde_json::Value = srv
        .client
        .post(format!("{}/api/studio/collections/export", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({ "presetIds": [], "collectionIds": [cid] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bundle["kind"], "prompt-ide.bundle");

    let imported: serde_json::Value = srv
        .client
        .post(format!("{}/api/studio/collections/import", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({ "bundle": bundle, "collisions": "copy" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imported["imported"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn compute_preflight_redacts_agent_paths_and_gates_colab_ops() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");
    let minted = mint_agent(
        &srv,
        "ops-agent",
        vec![AgentCapability::ComputeControl, AgentCapability::MetaRead],
    )
    .await;
    let agent_auth = format!("Bearer {}", minted.token);

    let preflight: serde_json::Value = srv
        .client
        .get(format!("{}/api/compute/preflight", srv.base_url))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(preflight["manifestReady"], true);
    assert_eq!(preflight["sshKey"]["path"], "");
    assert_eq!(preflight["sshClient"]["path"], "");

    let colab_sync: serde_json::Value = srv
        .client
        .post(format!("{}/api/compute/colab/sync", srv.base_url))
        .header("authorization", &agent_auth)
        .json(&serde_json::json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(colab_sync["status"], JobStatus::AwaitingApproval.as_str());

    let local_sync_agent = srv
        .client
        .post(format!("{}/api/compute/local/sync", srv.base_url))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(local_sync_agent.status(), 403);

    let local_sync_owner: serde_json::Value = srv
        .client
        .post(format!("{}/api/compute/local/sync", srv.base_url))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(local_sync_owner["kind"], "localSync");
}

#[tokio::test]
async fn studio_media_gallery_metadata_gate_and_batches_runs_detail() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let uploaded: serde_json::Value = srv
        .client
        .post(format!("{}/api/studio/media/upload", srv.base_url))
        .header("authorization", &owner_auth)
        .body(TINY_PNG.to_vec())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sha = uploaded["sha256"].as_str().unwrap().to_owned();
    assert!(
        uploaded["mediaUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );

    let gallery: serde_json::Value = srv
        .client
        .get(format!(
            "{}/api/studio/media/images?source=stored",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(gallery["total"], 1);

    let minted = mint_agent(
        &srv,
        "media-agent",
        vec![AgentCapability::AssetRead, AgentCapability::MetaRead],
    )
    .await;
    let agent_auth = format!("Bearer {}", minted.token);

    let _ = srv
        .client
        .post(format!("{}/api/auth/grants", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&CreateGrantPayload {
            token_id: minted.summary.id,
            resource_kind: ResourceKind::Asset,
            resource_id: sha.clone(),
            access_level: AccessLevel::Read,
            media_policy: MediaPolicy::SafeImagesOnly,
            expires_at: None,
        })
        .send()
        .await
        .unwrap();

    // PNG metadata strictly forbidden for Agent even with Asset Read grant
    let agent_meta = srv
        .client
        .get(format!(
            "{}/api/studio/media/metadata?sha256={sha}",
            srv.base_url
        ))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(agent_meta.status(), 403);

    let owner_meta = srv
        .client
        .get(format!(
            "{}/api/studio/media/metadata?sha256={sha}",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(owner_meta.status(), 200);
}

#[tokio::test]
async fn studio_media_models_and_batches_runs_detail() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");
    let minted = mint_agent(&srv, "models-agent", vec![AgentCapability::MetaRead]).await;
    let agent_auth = format!("Bearer {}", minted.token);

    let models: serde_json::Value = srv
        .client
        .get(format!(
            "{}/api/studio/media/models?kind=checkpoint",
            srv.base_url
        ))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(models["kind"], "checkpoint");

    for path in [
        "/api/runs?detail=true",
        "/api/batches",
        "/api/batches/current",
    ] {
        let resp = srv
            .client
            .get(format!("{}{path}", srv.base_url))
            .header("authorization", &owner_auth)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
    }

    let del_agent = srv
        .client
        .delete(format!("{}/api/runs/nonexistent", srv.base_url))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_agent.status(), 403);
}

#[tokio::test]
async fn compute_status_tolerates_null_runtime_state_and_active_put_returns_summary() {
    let (srv, services) = spawn_test_server_with_services().await;
    services
        .store
        .with_write(|tx| {
            for key in ["active_instance_url", "last_colab_tunnel"] {
                tx.execute(
                    "INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?1, 'null', '2026-12-08T00:00:00Z')",
                    params![key],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, StoreError>(())
        })
        .unwrap();

    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");
    let status_resp = srv
        .client
        .get(format!("{}/api/compute/status", srv.base_url))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(status_resp.status(), 200);
    let summary: ComputeStatusSummary = status_resp.json().await.unwrap();
    assert!(!summary.instances.is_empty());

    let put_resp = srv
        .client
        .put(format!("{}/api/compute/active", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({ "url": "" }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_resp.status(), 200);
    let put_summary: ComputeStatusSummary = put_resp.json().await.unwrap();
    assert!(!put_summary.instances.is_empty());
}
