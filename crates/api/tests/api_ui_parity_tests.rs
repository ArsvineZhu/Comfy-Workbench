#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::sync::Arc;
use std::time::Duration;

use reqwest::{Client, Method, Response};
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::net::TcpListener;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AccessLevel, AgentCapability, CreateGrantPayload, MediaPolicy, MintTokenRequest,
    MintTokenResponse, ResourceKind,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::files::mask_path;

const OWNER_TOKEN: &str = "owner-secret-ui-parity-token-999";

const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

struct ParityServer {
    _dir: tempfile::TempDir,
    base_url: String,
    services: Arc<AppServices>,
    client: Client,
}

impl ParityServer {
    async fn req(&self, method: Method, path: &str, token: &str, body: Option<Value>) -> Response {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.base_url))
            .header("authorization", format!("Bearer {token}"));
        if let Some(val) = body {
            req = req.json(&val);
        }
        req.send().await.unwrap()
    }

    async fn ok(&self, method: Method, path: &str, token: &str, body: Option<Value>) -> Value {
        let resp = self.req(method, path, token, body).await;
        assert_eq!(resp.status(), 200, "expected 200 for {path}");
        resp.json().await.unwrap()
    }

    async fn get_ok(&self, path: &str, token: &str) -> Value {
        self.ok(Method::GET, path, token, None).await
    }

    async fn post_ok(&self, path: &str, token: &str, body: Value) -> Value {
        self.ok(Method::POST, path, token, Some(body)).await
    }

    async fn get_raw(&self, path: &str) -> Response {
        self.client
            .get(format!("{}{path}", self.base_url))
            .send()
            .await
            .unwrap()
    }
}

async fn spawn_parity_server() -> ParityServer {
    let dir = tempdir().unwrap();
    let local_toml = dir.path().join("synthetic-local.toml");
    fs::write(&local_toml, "").unwrap();
    let cfg = CoreBootstrapConfig {
        data_dir: dir.path().join("data"),
        repo_root: Some(dir.path().to_path_buf()),
        local_config_path: Some(local_toml),
        in_memory_db: true,
        ..Default::default()
    };
    let services = AppServices::boot(cfg).unwrap();
    let app = build_router(Arc::clone(&services), ApiConfig::new(OWNER_TOKEN));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = Client::builder().no_proxy().build().unwrap();
    ParityServer {
        _dir: dir,
        base_url: format!("http://{addr}"),
        services,
        client,
    }
}

async fn mint_agent(srv: &ParityServer, caps: Vec<AgentCapability>) -> MintTokenResponse {
    let payload = serde_json::to_value(MintTokenRequest {
        name: "parity-agent".to_owned(),
        capabilities: caps,
        expires_at: None,
    })
    .unwrap();
    serde_json::from_value(srv.post_ok("/api/auth/tokens", OWNER_TOKEN, payload).await).unwrap()
}

async fn grant(
    srv: &ParityServer,
    token_id: &str,
    kind: ResourceKind,
    resource_id: &str,
    access: AccessLevel,
    policy: MediaPolicy,
) {
    let payload = serde_json::to_value(CreateGrantPayload {
        token_id: token_id.to_owned(),
        resource_kind: kind,
        resource_id: resource_id.to_owned(),
        access_level: access,
        media_policy: policy,
        expires_at: None,
    })
    .unwrap();
    let _ = srv.post_ok("/api/auth/grants", OWNER_TOKEN, payload).await;
}

#[tokio::test]
async fn signed_workspace_urls_and_mask_nsfw_gating() {
    let srv = spawn_parity_server().await;

    let added: Value = srv
        .client
        .post(format!("{}/api/vision/workspace", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .body(TINY_PNG.to_vec())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sha = added["sha256"].as_str().unwrap().to_owned();
    assert!(
        added["imageUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );
    assert!(
        added["thumbUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/thumb/")
    );
    assert!(added.get("maskUrl").is_none());

    let mpath = mask_path(&srv.services.data_dir, &sha).unwrap();
    fs::create_dir_all(mpath.parent().unwrap()).unwrap();
    fs::write(&mpath, TINY_PNG).unwrap();

    let urls = srv
        .get_ok(&format!("/api/assets/{sha}/signed-urls"), OWNER_TOKEN)
        .await;
    let mask_url = urls["maskUrl"].as_str().unwrap().to_owned();
    assert!(mask_url.starts_with(&format!("/api/media/mask/{sha}?")));
    assert!(!mask_url.contains("token="));

    let mask_resp = srv.get_raw(&mask_url).await;
    assert_eq!(mask_resp.status(), 200);
    assert_eq!(mask_resp.bytes().await.unwrap().as_ref(), TINY_PNG);

    let bad_mask = srv
        .get_raw(&format!("/api/media/mask/{sha}?token={OWNER_TOKEN}"))
        .await;
    assert_eq!(bad_mask.status(), 401);

    srv.services
        .assets
        .set_nsfw_verdict(&sha, true, "explicit", 0.99, "pixai")
        .unwrap();
    let agent = mint_agent(&srv, vec![AgentCapability::AssetRead]).await;
    grant(
        &srv,
        &agent.summary.id,
        ResourceKind::Asset,
        &sha,
        AccessLevel::Read,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    let ws = srv.get_ok("/api/vision/workspace", &agent.token).await;
    assert_eq!(ws.as_array().unwrap().len(), 1);
    assert!(ws[0].get("imageUrl").is_none());
    assert!(ws[0].get("maskUrl").is_none());

    let safe_mask_path = srv
        .services
        .signer
        .sign_media_path(
            &format!("/api/media/mask/{sha}"),
            &sha,
            MediaPolicy::SafeImagesOnly,
            Duration::from_mins(5),
        )
        .unwrap();
    assert_eq!(srv.get_raw(&safe_mask_path).await.status(), 403);

    let agent_del = srv
        .req(
            Method::DELETE,
            &format!("/api/vision/workspace/{sha}"),
            &agent.token,
            None,
        )
        .await;
    assert_eq!(agent_del.status(), 403);

    let del_ok = srv
        .ok(
            Method::DELETE,
            &format!("/api/vision/workspace/{sha}"),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(del_ok["ok"], true);

    let readded = srv
        .post_ok(
            "/api/vision/workspace",
            OWNER_TOKEN,
            json!({ "sha256": sha }),
        )
        .await;
    assert_eq!(readded["sha256"], sha);
}

#[tokio::test]
async fn vision_watermarks_character_colors_and_nsfw_check() {
    let srv = spawn_parity_server().await;
    let sha = srv.services.assets.import_bytes(TINY_PNG).unwrap().sha256;
    srv.services
        .assets
        .set_nsfw_verdict(&sha, false, "safe", 0.02, "pixai")
        .unwrap();
    let agent = mint_agent(&srv, vec![AgentCapability::AssetRead]).await;

    let ungranted = srv
        .req(
            Method::GET,
            &format!("/api/vision/watermarks/{sha}"),
            &agent.token,
            None,
        )
        .await;
    assert_eq!(ungranted.status(), 403);
    assert_eq!(
        ungranted.json::<Value>().await.unwrap()["code"],
        "GRANT_REQUIRED"
    );

    let _ = srv
        .ok(
            Method::PUT,
            &format!("/api/assets/{sha}/watermarks"),
            OWNER_TOKEN,
            Some(json!({ "regions": [{ "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.15 }] })),
        )
        .await;
    grant(
        &srv,
        &agent.summary.id,
        ResourceKind::Asset,
        &sha,
        AccessLevel::Read,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    let wm = srv
        .get_ok(&format!("/api/vision/watermarks/{sha}"), &agent.token)
        .await;
    assert_eq!(wm["maskRects"].as_array().unwrap().len(), 1);

    let colors = srv
        .get_ok(&format!("/api/vision/character-colors/{sha}"), &agent.token)
        .await;
    assert!(colors["colors"].is_null());

    let dismiss = srv
        .ok(
            Method::DELETE,
            &format!("/api/vision/watermarks/{sha}/suggestions"),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(dismiss["ok"], true);

    let check = srv
        .post_ok(
            "/api/vision/nsfw/check",
            OWNER_TOKEN,
            json!({
                "shas": [sha]
            }),
        )
        .await;
    assert_eq!(check["results"][&sha]["isNsfw"], false);
}

async fn seed_alice_lora_project(srv: &ParityServer) -> String {
    let mut buf = std::io::Cursor::new(Vec::new());
    image::RgbImage::from_pixel(64, 64, image::Rgb([235, 195, 175]))
        .write_to(&mut buf, image::ImageFormat::Png)
        .unwrap();
    let sha = srv
        .services
        .assets
        .import_bytes(&buf.into_inner())
        .unwrap()
        .sha256;
    let _ = srv
        .post_ok(
            "/api/lora/projects",
            OWNER_TOKEN,
            json!({
                "name": "alice-ui",
                "preset": "locon",
                "baseModel": "base.safetensors",
                "predictionType": "eps",
                "triggerWord": "alice_v1"
            }),
        )
        .await;
    let _ = srv
        .ok(
            Method::PUT,
            &format!("/api/lora/projects/alice-ui/items/{sha}"),
            OWNER_TOKEN,
            Some(json!({ "groupFolder": "main", "captionOverride": "alice_v1, 1girl", "excluded": false })),
        )
        .await;
    sha
}

#[tokio::test]
async fn lora_base_models_patch_plan_calibration_and_delete() {
    let srv = spawn_parity_server().await;
    let sha = seed_alice_lora_project(&srv).await;

    let base_models = srv.get_ok("/api/lora/base-models", OWNER_TOKEN).await;
    assert!(!base_models.as_array().unwrap().is_empty());

    let patched = srv
        .ok(
            Method::PATCH,
            "/api/lora/projects/alice-ui",
            OWNER_TOKEN,
            Some(json!({ "triggerWord": "alice_v2", "targetSteps": 1200, "extraBlacklist": ["watermark"] })),
        )
        .await;
    assert_eq!(patched["summary"]["triggerWord"], "alice_v2");
    assert_eq!(patched["config"]["targetSteps"], 1200);
    assert!(
        patched["items"][0]["mediaUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );

    let plan = srv
        .post_ok(
            "/api/lora/projects/alice-ui/plan",
            OWNER_TOKEN,
            json!({ "preset": "lora", "targetSteps": 900, "vramGb": 12.0 }),
        )
        .await;
    assert_eq!(plan["preset"], "lora");
    assert_eq!(plan["maxTrainSteps"], 900);

    let bt = srv
        .post_ok(
            "/api/lora/projects/alice-ui/batch-tags",
            OWNER_TOKEN,
            json!({ "sha256s": [sha], "addTags": ["blue_eyes"], "removeTags": [] }),
        )
        .await;
    assert_eq!(bt["updatedCount"], 1);

    let cal = srv
        .post_ok(
            "/api/lora/projects/alice-ui/calibration",
            OWNER_TOKEN,
            json!({ "profileName": "alice-ui-grade", "strategy": "semantic" }),
        )
        .await;
    assert_eq!(cal["profile"]["version"], 1);
    assert_eq!(cal["profile"]["name"], "alice-ui-grade");
    assert_eq!(cal["profile"]["usedCount"], 1);
    let rel_path = cal["items"][0]["relPath"].as_str().unwrap().to_owned();

    let saved = srv
        .post_ok(
            "/api/lora/projects/alice-ui/calibration/override",
            OWNER_TOKEN,
            json!({ "relPath": rel_path, "regime": "night_dim" }),
        )
        .await;
    assert_eq!(saved["profile"]["overrideCount"], 1);
    assert_eq!(saved["profile"]["regimes"][0]["id"], "night_dim");

    let reloaded = srv
        .post_ok(
            "/api/lora/projects/alice-ui/calibration",
            OWNER_TOKEN,
            json!({}),
        )
        .await;
    assert_eq!(reloaded["profile"]["name"], "alice-ui-grade");
    assert_eq!(reloaded["profile"]["overrideCount"], 1);
    assert_eq!(reloaded["profile"]["regimes"][0]["id"], "night_dim");

    let deleted = srv
        .post_ok(
            "/api/lora/projects/alice-ui/delete-items",
            OWNER_TOKEN,
            json!({ "sha256s": [sha] }),
        )
        .await;
    assert_eq!(deleted["ok"], true);
    assert_eq!(deleted["deletedCount"], 1);
    assert_eq!(deleted["remainingCount"], 0);
}

#[tokio::test]
async fn lora_agent_grants_and_approval_gates() {
    let srv = spawn_parity_server().await;
    let _ = seed_alice_lora_project(&srv).await;

    let agent = mint_agent(
        &srv,
        vec![AgentCapability::LoraRead, AgentCapability::LoraWrite],
    )
    .await;
    let ungranted_plan = srv
        .req(
            Method::POST,
            "/api/lora/projects/alice-ui/plan",
            &agent.token,
            Some(json!({})),
        )
        .await;
    assert_eq!(ungranted_plan.status(), 403);
    assert_eq!(
        ungranted_plan.json::<Value>().await.unwrap()["code"],
        "GRANT_REQUIRED"
    );

    grant(
        &srv,
        &agent.summary.id,
        ResourceKind::LoraProject,
        "alice-ui",
        AccessLevel::Run,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    let agent_patch = srv
        .req(
            Method::PATCH,
            "/api/lora/projects/alice-ui",
            &agent.token,
            Some(json!({ "targetSteps": 500 })),
        )
        .await;
    assert_eq!(agent_patch.status(), 403);

    for path in [
        "/api/lora/projects/alice-ui/watermark-scan",
        "/api/lora/projects/alice-ui/colab/push",
        "/api/lora/projects/alice-ui/colab/setup",
        "/api/lora/projects/alice-ui/colab/train",
        "/api/lora/projects/alice-ui/colab/deploy",
        "/api/lora/projects/alice-ui/colab/attach",
    ] {
        let job = srv.post_ok(path, &agent.token, json!({})).await;
        assert_eq!(job["status"], "awaitingApproval", "path {path}: {job}");
    }
}
