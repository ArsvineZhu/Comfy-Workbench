#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::time::Duration;

use reqwest::Client;
use tempfile::tempdir;
use tokio::net::TcpListener;
use uuid::Uuid;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalPatch, AgentProposalStatus, ApplyProposalResponse,
    CreateGrantPayload, CreateProposalPayload, MediaPolicy, MintTokenRequest, MintTokenResponse,
    ResourceKind,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_workflows::{CollectionShared, ModelBinding, PromptCollection};

const TEST_OWNER_TOKEN: &str = "owner-secret-token-for-api-tests-123456";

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

fn make_collection(id: String, title: &str) -> PromptCollection {
    PromptCollection {
        kind: "prompt-ide.collection".to_owned(),
        schema_version: 2,
        id,
        title: title.to_owned(),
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
    }
}

async fn mint_agent(srv: &TestServer, caps: Vec<AgentCapability>) -> MintTokenResponse {
    srv.client
        .post(format!("{}/api/auth/tokens", srv.base_url))
        .header("authorization", format!("Bearer {TEST_OWNER_TOKEN}"))
        .json(&MintTokenRequest {
            name: "test-agent".to_owned(),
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

async fn grant_collection(
    srv: &TestServer,
    token_id: String,
    collection_id: String,
    access_level: AccessLevel,
) {
    let granted = srv
        .client
        .post(format!("{}/api/auth/grants", srv.base_url))
        .header("authorization", format!("Bearer {TEST_OWNER_TOKEN}"))
        .json(&CreateGrantPayload {
            token_id,
            resource_kind: ResourceKind::Collection,
            resource_id: collection_id,
            access_level,
            media_policy: MediaPolicy::MetadataOnly,
            expires_at: None,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(granted.status(), 200);
}

#[tokio::test]
async fn health_cookie_session_and_query_token_rejection() {
    let srv = spawn_test_server().await;

    let health = srv
        .client
        .get(format!("{}/health", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), 200);
    assert!(health.headers().contains_key("server-timing"));
    assert_eq!(health.headers()["x-content-type-options"], "nosniff");
    assert_eq!(health.headers()["x-frame-options"], "DENY");
    let body: serde_json::Value = health.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["apiVersion"], 2);

    let unauth = srv
        .client
        .get(format!("{}/api/system/info", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    let qtok = srv
        .client
        .get(format!(
            "{}/api/system/info?token={TEST_OWNER_TOKEN}",
            srv.base_url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(qtok.status(), 401);

    let bad_sess = srv
        .client
        .post(format!("{}/api/auth/session", srv.base_url))
        .json(&serde_json::json!({ "token": "wrong" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_sess.status(), 401);

    let ok_sess = srv
        .client
        .post(format!("{}/api/auth/session", srv.base_url))
        .json(&serde_json::json!({ "token": TEST_OWNER_TOKEN }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_sess.status(), 200);
    let set_cookie = ok_sess.headers()["set-cookie"].to_str().unwrap().to_owned();
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();

    let info: serde_json::Value = srv
        .client
        .get(format!("{}/api/system/info", srv.base_url))
        .header("cookie", cookie_pair)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["principal"]["kind"], "owner");
    assert!(info.get("dataDir").and_then(|v| v.as_str()).is_some());

    let cleared = srv
        .client
        .delete(format!("{}/api/auth/session", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(cleared.status(), 200);
    assert!(
        cleared.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .contains("Max-Age=0")
    );
}

fn title_only_patch(title: &str) -> AgentProposalPatch {
    AgentProposalPatch::PatchScene {
        scene_id: None,
        collection_title: Some(title.to_owned()),
        title: None,
        section_title: None,
        sections: None,
        positive: None,
        add_tokens: None,
        remove_tokens: None,
        negative: None,
        add_negative: None,
    }
}

#[tokio::test]
async fn owner_vs_agent_redaction_grants_and_proposals() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");
    let minted = mint_agent(
        &srv,
        vec![
            AgentCapability::MetaRead,
            AgentCapability::SceneRead,
            AgentCapability::ScenePropose,
        ],
    )
    .await;
    let agent_auth = format!("Bearer {}", minted.token);

    let agent_info: serde_json::Value = srv
        .client
        .get(format!("{}/api/system/info", srv.base_url))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(agent_info["principal"]["kind"], "agent");
    assert!(agent_info.get("dataDir").is_none());
    assert!(agent_info.get("repoRoot").is_none());

    let cid = Uuid::new_v4().to_string();
    let created = srv
        .client
        .post(format!("{}/api/studio/collections", srv.base_url))
        .header("authorization", &owner_auth)
        .json(&make_collection(cid.clone(), "Private Collection"))
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), 200);

    let denied = srv
        .client
        .get(format!("{}/api/studio/collections/{cid}", srv.base_url))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    let err_json: serde_json::Value = denied.json().await.unwrap();
    assert_eq!(err_json["code"], "GRANT_REQUIRED");
    assert_eq!(err_json["details"]["resourceKind"], "collection");

    grant_collection(&srv, minted.summary.id, cid.clone(), AccessLevel::Propose).await;

    let read_ok = srv
        .client
        .get(format!("{}/api/studio/collections/{cid}", srv.base_url))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(read_ok.status(), 200);

    let prop: serde_json::Value = srv
        .client
        .post(format!("{}/api/auth/proposals", srv.base_url))
        .header("authorization", &agent_auth)
        .json(&CreateProposalPayload {
            resource_kind: ResourceKind::Collection,
            resource_id: cid,
            summary: "Suggest tag polish".to_owned(),
            patch: title_only_patch("Polished Collection"),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let prop_id = prop["id"].as_str().unwrap();

    let apply_url = format!("{}/api/auth/proposals/{prop_id}/apply", srv.base_url);
    let bad_apply = srv
        .client
        .post(&apply_url)
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_apply.status(), 403);

    let applied: ApplyProposalResponse = srv
        .client
        .post(&apply_url)
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(applied.proposal.status, AgentProposalStatus::Applied);
    assert_eq!(
        applied.collection.unwrap().collection.title,
        "Polished Collection"
    );
}

#[tokio::test]
async fn signed_media_hmac_verification_and_nsfw_gating() {
    let srv = spawn_test_server().await;
    let owner_auth = format!("Bearer {TEST_OWNER_TOKEN}");

    let imported: serde_json::Value = srv
        .client
        .post(format!("{}/api/assets/import", srv.base_url))
        .header("authorization", &owner_auth)
        .body(TINY_PNG.to_vec())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sha = imported["sha256"].as_str().unwrap().to_owned();

    let urls: serde_json::Value = srv
        .client
        .get(format!("{}/api/assets/{sha}/signed-urls", srv.base_url))
        .header("authorization", &owner_auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let blob_url = urls["blobUrl"].as_str().unwrap();
    let thumb_url = urls["thumbUrl"].as_str().unwrap();

    let blob_resp = srv
        .client
        .get(format!("{}{blob_url}", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(blob_resp.status(), 200);
    assert_eq!(blob_resp.bytes().await.unwrap().as_ref(), TINY_PNG);

    let thumb_resp = srv
        .client
        .get(format!("{}{thumb_url}", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(thumb_resp.status(), 200);

    let tampered = srv
        .client
        .get(format!("{}{blob_url}00", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(tampered.status(), 401);

    let qtok = srv
        .client
        .get(format!(
            "{}/api/media/blob/{sha}?token={TEST_OWNER_TOKEN}",
            srv.base_url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(qtok.status(), 401);

    let _ = srv
        .services
        .assets
        .set_nsfw_verdict(&sha, true, "explicit", 0.99, "test")
        .unwrap();
    let safe_signed = srv
        .services
        .signer
        .sign_media_path(
            &format!("/api/media/blob/{sha}"),
            &sha,
            MediaPolicy::SafeImagesOnly,
            Duration::from_mins(5),
        )
        .unwrap();
    let blocked = srv
        .client
        .get(format!("{}{safe_signed}", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(blocked.status(), 403);
}

#[tokio::test]
async fn spa_deep_links_return_200_and_unknown_api_returns_404() {
    let dir = tempdir().unwrap();
    let spa_dir = dir.path().join("dist");
    std::fs::create_dir_all(&spa_dir).unwrap();
    std::fs::write(spa_dir.join("index.html"), "<!doctype html><div>spa</div>").unwrap();

    let cfg = CoreBootstrapConfig {
        data_dir: dir.path().to_path_buf(),
        in_memory_db: true,
        ..Default::default()
    };
    let services = AppServices::boot(cfg).unwrap();
    let app = build_router(
        Arc::clone(&services),
        ApiConfig::new(TEST_OWNER_TOKEN).with_spa_dist_dir(Some(spa_dir)),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = Client::builder().no_proxy().build().unwrap();

    let spa_resp = client
        .get(format!("http://{addr}/hub/compute"))
        .send()
        .await
        .unwrap();
    assert_eq!(spa_resp.status(), 200);
    assert!(spa_resp.text().await.unwrap().contains("<div>spa</div>"));

    let missing_api = client
        .get(format!("http://{addr}/api/nonexistent"))
        .header("authorization", format!("Bearer {TEST_OWNER_TOKEN}"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_api.status(), 404);
}
