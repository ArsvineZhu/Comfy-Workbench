#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::Client;
use tempfile::tempdir;
use tokio::net::TcpListener;
use uuid::Uuid;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AgentCapability, DictionaryLintRequest, DictionaryLookupRequest, DomainEvent,
    JobApprovePayload, JobKind, JobPayload, JobStatus, MintTokenRequest, MintTokenResponse,
    ResourceKind, ResourceRef, Sensitivity, SettingsMap,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::jobs::EnqueueJobRequest;

const TEST_OWNER_TOKEN: &str = "owner-secret-token-for-sse-tests-789012";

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

#[tokio::test]
async fn sse_events_filter_by_principal_and_replay_last_event_id() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let minted: MintTokenResponse = srv
        .client
        .post(format!("{}/api/auth/tokens", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&MintTokenRequest {
            name: "sse-agent".to_owned(),
            capabilities: vec![AgentCapability::MetaRead],
            expires_at: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let _ = srv.services.events.publish(
        None,
        Sensitivity::SensitiveMedia,
        DomainEvent::ComfyPreview {
            prompt_id: "p-secret".to_owned(),
            node_id: None,
            mime_type: "image/jpeg".to_owned(),
            data_url: "data:image/jpeg;base64,AAAA".to_owned(),
        },
    );
    let _ = srv.services.events.publish(
        Some(ResourceRef {
            kind: ResourceKind::Collection,
            id: Uuid::new_v4().to_string(),
        }),
        Sensitivity::UserContent,
        DomainEvent::CollectionUpdated {
            collection_id: "private-col".to_owned(),
            revision: "rev1".to_owned(),
            updated_at: chrono::Utc::now(),
        },
    );
    let _ = srv.services.events.publish(
        None,
        Sensitivity::Public,
        DomainEvent::SettingsChanged {
            keys: vec!["locale".to_owned()],
            updated_at: chrono::Utc::now(),
        },
    );
    tokio::time::sleep(Duration::from_millis(50)).await;

    let resp = srv
        .client
        .get(format!("{}/api/events", srv.base_url))
        .header("authorization", format!("Bearer {}", minted.token))
        .header("last-event-id", "0")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    let mut stream = resp.bytes_stream();
    let chunk = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let text = String::from_utf8_lossy(&chunk);
    assert!(text.contains("settings_changed"));
    assert!(!text.contains("comfy_preview"));
    assert!(!text.contains("private-col"));
}

#[tokio::test]
async fn dictionary_and_settings_endpoints_work() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let mut patch = BTreeMap::new();
    patch.insert("locale".to_owned(), "en-US".to_owned());
    let updated: SettingsMap = srv
        .client
        .put(format!("{}/api/settings", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&SettingsMap::from(patch))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated.get("locale").map(String::as_str), Some("en-US"));

    let wl = srv
        .client
        .post(format!("{}/api/dictionary/whitelist", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&serde_json::json!({ "tag": "api_custom_tag", "translation": "自定义标签" }))
        .send()
        .await
        .unwrap();
    assert_eq!(wl.status(), 200);

    let search: serde_json::Value = srv
        .client
        .get(format!(
            "{}/api/dictionary/search?q=api_custom",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(search["total"], 1);

    let lookup: serde_json::Value = srv
        .client
        .post(format!("{}/api/dictionary/lookup", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&DictionaryLookupRequest {
            tags: vec!["api_custom_tag".to_owned()],
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lookup["items"][0]["found"], true);

    let lint = srv
        .client
        .post(format!("{}/api/dictionary/lint", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&DictionaryLintRequest {
            prompt: "api_custom_tag, api_custom_tag".to_owned(),
            negative: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(lint.status(), 200);
}

#[tokio::test]
async fn jobs_approval_and_mcp_auth_middleware_work() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let job = srv
        .services
        .jobs
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ModelDownload,
            label: "needs approval".to_owned(),
            origin_principal_id: "tok-x".to_owned(),
            resource_ref: None,
            payload: JobPayload::ModelDownload {
                model_id: "demo-model".to_owned(),
                override_url: None,
                use_loopback_client: false,
            },
            requires_approval: true,
        })
        .unwrap();
    let approved: serde_json::Value = srv
        .client
        .post(format!("{}/api/jobs/{}/approve", srv.base_url, job.id))
        .header("authorization", &owner_auth)
        .json(&JobApprovePayload {
            approved: true,
            reason: None,
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(approved["status"], JobStatus::Queued.as_str());

    let mcp_unauth = srv
        .client
        .post(format!("{}/mcp", srv.base_url))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_unauth.status(), 401);

    let mcp_init = srv
        .client
        .post(format!("{}/mcp", srv.base_url))
        .header("authorization", &owner_auth)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "api-test", "version": "1.0.0" }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_ne!(mcp_init.status(), 401);
    assert_ne!(mcp_init.status(), 404);
}
