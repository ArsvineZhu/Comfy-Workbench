#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::sync::Arc;

use reqwest::Client;
use tempfile::tempdir;
use tokio::net::TcpListener;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AgentCapability, MintTokenRequest, MintTokenResponse, Principal, SubmitGenerationRequest,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_generation::ComfyTarget;

const TEST_OWNER_TOKEN: &str = "owner-secret-token-for-wave2-tests-777777";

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
    services: Arc<AppServices>,
    client: Client,
}

async fn spawn_test_server() -> TestServer {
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
    TestServer {
        _dir: dir,
        base_url: format!("http://{addr}"),
        services,
        client,
    }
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
async fn cancel_batch_returns_updated_batch_summary() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let (batch, _job) = srv
        .services
        .generation
        .submit_single(
            &Principal::Owner,
            ComfyTarget {
                kind: "local".to_owned(),
                name: "Local ComfyUI".to_owned(),
                url: "http://127.0.0.1:8188".to_owned(),
            },
            serde_json::json!({ "nodes": [], "links": [] }),
            SubmitGenerationRequest {
                request_id: None,
                workflow_name: "test.json".to_owned(),
                title: Some("Cancel Test".to_owned()),
                collection_id: None,
                scene_id: None,
                positive: "1girl".to_owned(),
                negative: String::new(),
                overrides: BTreeMap::new(),
                input_assets: BTreeMap::new(),
                random_seed: false,
                seed: Some(42),
                batch_size: Some(1),
                instance_url: None,
            },
        )
        .unwrap();

    let resp: serde_json::Value = srv
        .client
        .post(format!("{}/api/batches/{}/cancel", srv.base_url, batch.id))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp["cancelled"], true);
    assert_eq!(resp["batchId"], batch.id);
    assert_eq!(resp["batch"]["id"], batch.id);
    assert_eq!(resp["batch"]["items"][0]["status"], "cancelled");
}

#[tokio::test]
async fn media_vision_route_promotes_asset_for_owner_and_blocks_agent() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");
    let minted = mint_agent(&srv, "vision-agent", vec![AgentCapability::AssetRead]).await;
    let agent_auth = format!("Bearer {}", minted.token);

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

    let agent_vis = srv
        .client
        .post(format!("{}/api/studio/media/vision", srv.base_url))
        .header("authorization", &agent_auth)
        .json(&serde_json::json!({ "sha256": sha }))
        .send()
        .await
        .unwrap();
    assert_eq!(agent_vis.status(), 403);

    let owner_vis: serde_json::Value = srv
        .client
        .post(format!("{}/api/studio/media/vision", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({ "sha256": sha }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(owner_vis["asset"]["sha256"], sha);
    assert_eq!(owner_vis["asset"]["inVisionWorkspace"], true);
    assert!(
        owner_vis["asset"]["imageUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );
    assert!(
        owner_vis["asset"]["thumbUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/thumb/")
    );
}

#[tokio::test]
async fn intelligence_routes_are_owner_only_mask_secrets_and_fallback_offline() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");
    let minted = mint_agent(&srv, "intel-agent", vec![AgentCapability::MetaRead]).await;
    let agent_auth = format!("Bearer {}", minted.token);

    let agent_llm = srv
        .client
        .get(format!(
            "{}/api/studio/intelligence/llm-settings",
            srv.base_url
        ))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(agent_llm.status(), 403);

    let secret_key = "sk-super-secret-live-key-9876";
    let saved_llm: serde_json::Value = srv
        .client
        .put(format!(
            "{}/api/studio/intelligence/llm-settings",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({
            "enabled": true,
            "baseUrl": "https://api.example.com/v1",
            "model": "gpt-4o-mini",
            "apiKey": secret_key,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved_llm["hasApiKey"], true);
    assert_eq!(saved_llm["apiKeyPreview"], "sk-***9876");
    assert!(!saved_llm.to_string().contains(secret_key));

    let fetched_llm: serde_json::Value = srv
        .client
        .get(format!(
            "{}/api/studio/intelligence/llm-settings",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fetched_llm["apiKeyPreview"], "sk-***9876");
    assert!(!fetched_llm.to_string().contains(secret_key));

    let tags: serde_json::Value = srv
        .client
        .post(format!(
            "{}/api/studio/intelligence/scene-to-tags",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({
            "description": "1girl, sunset, 不要 blurry",
            "includeSensitive": false,
            "useLlm": false,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tags["engine"], "offline");
    assert!(tags["groups"].is_array());
    assert_eq!(tags["negative"].as_array().unwrap().len(), 1);
}
