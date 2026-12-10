use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use reqwest::{Client, Method, Response};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tempfile::{TempDir, tempdir};
use tokio::net::TcpListener;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AccessLevel, AgentCapability, CreateGrantPayload, MediaPolicy, MintTokenRequest,
    MintTokenResponse, PromptCollection, PromptScene, ResourceKind, SceneOverride, TagSection,
    TagToken,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_workflows::{CollectionShared, ModelBinding};

pub const OWNER_TOKEN: &str = "owner-secret-token-for-api-tests-123456";

pub const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

pub fn make_jpeg_bytes() -> Vec<u8> {
    let img = image::RgbImage::from_pixel(32, 32, image::Rgb([220, 180, 160]));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Jpeg).unwrap();
    buf.into_inner()
}

pub fn make_png_64() -> Vec<u8> {
    let mut buf = Cursor::new(Vec::new());
    image::RgbImage::from_pixel(64, 64, image::Rgb([235, 195, 175]))
        .write_to(&mut buf, image::ImageFormat::Png)
        .unwrap();
    buf.into_inner()
}

pub struct TestServer {
    dir: TempDir,
    pub base_url: String,
    pub services: Arc<AppServices>,
    pub client: Client,
}

impl TestServer {
    pub fn repo_root(&self) -> &Path {
        self.dir.path()
    }

    pub async fn req(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> Response {
        let mut req = self
            .client
            .request(method, format!("{}{path}", self.base_url))
            .header("authorization", format!("Bearer {token}"));
        if let Some(val) = body {
            req = req.json(&val);
        }
        req.send().await.unwrap()
    }

    pub async fn ok(&self, method: Method, path: &str, token: &str, body: Option<Value>) -> Value {
        let resp = self.req(method, path, token, body).await;
        assert_eq!(resp.status(), 200, "expected 200 for {path}");
        resp.json().await.unwrap()
    }

    pub async fn get_ok(&self, path: &str, token: &str) -> Value {
        self.ok(Method::GET, path, token, None).await
    }

    pub async fn post_ok(&self, path: &str, token: &str, body: Value) -> Value {
        self.ok(Method::POST, path, token, Some(body)).await
    }

    pub async fn post_json<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        token: &str,
        body: &B,
    ) -> R {
        let resp = self
            .client
            .post(format!("{}{path}", self.base_url))
            .header("authorization", format!("Bearer {token}"))
            .json(body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "expected 200 for POST {path}");
        resp.json().await.unwrap()
    }

    pub async fn send_empty<R: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: &str,
    ) -> R {
        let resp = self
            .client
            .request(method, format!("{}{path}", self.base_url))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "expected 200 for {path}");
        resp.json().await.unwrap()
    }

    pub async fn get_json<R: DeserializeOwned>(&self, path: &str, token: &str) -> R {
        self.send_empty(Method::GET, path, token).await
    }

    pub async fn post_empty<R: DeserializeOwned>(&self, path: &str, token: &str) -> R {
        self.send_empty(Method::POST, path, token).await
    }

    pub async fn delete_json<R: DeserializeOwned>(&self, path: &str, token: &str) -> R {
        self.send_empty(Method::DELETE, path, token).await
    }

    pub async fn get_raw(&self, path: &str) -> Response {
        self.client
            .get(format!("{}{path}", self.base_url))
            .send()
            .await
            .unwrap()
    }

    pub async fn mint_agent(&self, name: &str, caps: Vec<AgentCapability>) -> MintTokenResponse {
        self.post_json(
            "/api/auth/tokens",
            OWNER_TOKEN,
            &MintTokenRequest {
                name: name.to_owned(),
                capabilities: caps,
                expires_at: None,
            },
        )
        .await
    }

    pub async fn grant(
        &self,
        token_id: &str,
        kind: ResourceKind,
        resource_id: &str,
        access: AccessLevel,
        policy: MediaPolicy,
    ) {
        let _: Value = self
            .post_json(
                "/api/auth/grants",
                OWNER_TOKEN,
                &CreateGrantPayload {
                    token_id: token_id.to_owned(),
                    resource_kind: kind,
                    resource_id: resource_id.to_owned(),
                    access_level: access,
                    media_policy: policy,
                    expires_at: None,
                },
            )
            .await;
    }
}

pub async fn spawn_server() -> TestServer {
    spawn_server_with_spa(None).await
}

pub async fn spawn_server_with_spa(spa_dist_dir: Option<PathBuf>) -> TestServer {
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
    let services = AppServices::boot(&cfg).unwrap();
    let app = build_router(
        Arc::clone(&services),
        ApiConfig::new(OWNER_TOKEN).with_spa_dist_dir(spa_dist_dir),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = Client::builder().no_proxy().build().unwrap();
    TestServer {
        dir,
        base_url: format!("http://{addr}"),
        services,
        client,
    }
}

pub fn make_collection(id: String, title: &str) -> PromptCollection {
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

pub fn sample_collection(cid: &str, sid: &str) -> PromptCollection {
    let mut col = make_collection(cid.to_owned(), "Original Collection");
    col.active_scene_id = Some(sid.to_owned());
    col.scenes = vec![PromptScene {
        id: sid.to_owned(),
        title: "Original Scene".to_owned(),
        folder_id: None,
        note: None,
        labels: None,
        r#override: SceneOverride::default(),
        workflow: None,
        sections: vec![TagSection {
            id: "sec-1".to_owned(),
            title: "Lighting".to_owned(),
            enabled: true,
            tokens: vec![
                TagToken {
                    id: "t1".to_owned(),
                    raw: "1girl".to_owned(),
                    enabled: true,
                    redacted: None,
                    origin: None,
                },
                TagToken {
                    id: "t2".to_owned(),
                    raw: "dim_light".to_owned(),
                    enabled: true,
                    redacted: None,
                    origin: None,
                },
            ],
        }],
        negative: Vec::new(),
        updated_at: chrono::Utc::now().to_rfc3339(),
    }];
    col
}
