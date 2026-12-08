use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::middleware::{self, Next};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use uuid::Uuid;
use workbench_contracts::{AgentCapability, LoraPreset, PredictionType, Principal};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_dictionary::{
    DictionaryEntry, DictionaryIndex, DictionarySnapshot, SNAPSHOT_FORMAT_VERSION, TagCategory,
};
use workbench_mcp::build_mcp_http_service;
use workbench_platform::store::{StoreError, params};
use workbench_training::{CreateProjectRequest, LoraProjectConfig, UpsertItemRequest};
use workbench_workflows::{
    CollectionShared, ModelBinding, PromptCollection, PromptScene, SceneOverride, TagToken,
    WardrobeMode,
};

/// Minimal valid 1x1 RGB PNG (synthesized constant bytes — no user images ever touched).
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D, 0xB0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
    0x44, 0xAE, 0x42, 0x60, 0x82,
];

pub const OWNER_TOKEN: &str = "owner-test-token-mcp";

pub struct TestFixture {
    _tmp: TempDir,
    pub services: Arc<AppServices>,
    pub collection_id: String,
    pub run_id: String,
    pub nsfw_sha: String,
    pub lora_project: String,
    pub agent_token: String,
    pub agent_token_id: String,
}

fn build_synthetic_dictionary() -> DictionaryIndex {
    let entries = vec![
        DictionaryEntry {
            canonical: "1girl".to_owned(),
            translation: "1个女孩".to_owned(),
            category: TagCategory::General,
            post_count: 5_000_000,
            aliases: vec!["one_girl".to_owned()],
            wiki: String::new(),
        },
        DictionaryEntry {
            canonical: "solo".to_owned(),
            translation: "单人".to_owned(),
            category: TagCategory::General,
            post_count: 4_000_000,
            aliases: Vec::new(),
            wiki: String::new(),
        },
        DictionaryEntry {
            canonical: "2girls".to_owned(),
            translation: "2个女孩".to_owned(),
            category: TagCategory::General,
            post_count: 1_000_000,
            aliases: Vec::new(),
            wiki: String::new(),
        },
        DictionaryEntry {
            canonical: "nude".to_owned(),
            translation: "裸体".to_owned(),
            category: TagCategory::General,
            post_count: 800_000,
            aliases: Vec::new(),
            wiki: String::new(),
        },
    ];
    DictionaryIndex::from_snapshot(DictionarySnapshot {
        version: SNAPSHOT_FORMAT_VERSION,
        revision: "synthetic-test-v1".to_owned(),
        sources: Vec::new(),
        entries,
    })
}

fn seed_collection(services: &AppServices) -> Result<String, Box<dyn std::error::Error>> {
    let collection_id = Uuid::new_v4().to_string();
    let scene_id = Uuid::new_v4().to_string();
    let collection = PromptCollection {
        kind: "prompt-ide.collection".to_owned(),
        schema_version: 2,
        id: collection_id.clone(),
        title: "Secret Studio Set".to_owned(),
        base_preset_id: None,
        workflow_name: None,
        model_binding: ModelBinding {
            checkpoint: Some("base.safetensors".to_owned()),
            character_lora: None,
            style_lora: None,
        },
        workflow_params: None,
        shared: CollectionShared {
            triggers: Vec::new(),
            style: Vec::new(),
            character: vec![
                TagToken {
                    id: "t1".to_owned(),
                    raw: "1girl".to_owned(),
                    enabled: true,
                    redacted: None,
                    origin: None,
                },
                TagToken {
                    id: "t2".to_owned(),
                    raw: "private_secret_kink".to_owned(),
                    enabled: true,
                    redacted: Some(true),
                    origin: None,
                },
            ],
            wardrobe: Vec::new(),
            negative: Vec::new(),
        },
        active_scene_id: Some(scene_id.clone()),
        scene_folders: None,
        scenes: vec![PromptScene {
            id: scene_id,
            title: "Scene A".to_owned(),
            note: None,
            folder_id: None,
            labels: None,
            sections: Vec::new(),
            r#override: SceneOverride {
                wardrobe_mode: WardrobeMode::Inherit,
                wardrobe_tokens: Vec::new(),
                suppressed_token_ids: Vec::new(),
            },
            negative: Vec::new(),
            workflow: None,
            updated_at: chrono::Utc::now().to_rfc3339(),
        }],
        lint_enabled: true,
        default_scene_sections: Vec::new(),
    };
    services
        .workflows
        .put_collection(&Principal::Owner, &collection, None, true)?;
    Ok(collection_id)
}

fn seed_nsfw_asset_and_run(
    services: &AppServices,
) -> Result<(String, String), Box<dyn std::error::Error>> {
    let asset = services.assets.import_bytes(TINY_PNG)?;
    let nsfw_sha = asset.sha256;
    services
        .assets
        .set_nsfw_verdict(&nsfw_sha, true, "explicit", 0.98, "pixai")?;
    services.store.with_write(|tx| {
        tx.execute(
            "INSERT INTO asset_tags (sha256, category, tag, score) VALUES (?1, 'general', '1girl', 0.99)",
            params![&nsfw_sha],
        )
        .map_err(StoreError::from)?;
        tx.execute(
            "INSERT INTO asset_tags (sha256, category, tag, score) VALUES (?1, 'general', 'nude', 0.95)",
            params![&nsfw_sha],
        )
        .map_err(StoreError::from)?;
        Ok::<_, StoreError>(())
    })?;

    let run_id = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().to_rfc3339();
    services.store.with_write(|tx| {
        tx.execute(
            "INSERT INTO runs (submission_id, instance_kind, instance_name, instance_url, workflow_id, \
             state, title, positive, negative, documents_json, params_json, raw_json, created_at, updated_at) \
             VALUES (?1, 'local', 'local', 'http://127.0.0.1:8188', 'test.json', 'completed', 'NSFW Run', \
             '1girl, nude', 'lowres', '{}', '{}', '{}', ?2, ?2)",
            params![&run_id, &now],
        )
        .map_err(StoreError::from)?;
        tx.execute(
            "INSERT INTO run_outputs (run_id, position, node_execution_id, image_type, filename, subfolder, \
             stage, asset_sha256, instance_url) \
             VALUES (?1, 0, '9', 'output', 'out.png', '', 'saved', ?2, 'http://127.0.0.1:8188')",
            params![&run_id, &nsfw_sha],
        )
        .map_err(StoreError::from)?;
        Ok::<_, StoreError>(())
    })?;
    Ok((nsfw_sha, run_id))
}

pub fn setup_fixture() -> Result<TestFixture, Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let synthetic_local = tmp.path().join("test-local.toml");
    std::fs::write(&synthetic_local, "")?;
    let config = CoreBootstrapConfig {
        data_dir: tmp.path().join("data"),
        repo_root: Some(tmp.path().to_path_buf()),
        manifest_path: None,
        local_config_path: Some(synthetic_local),
        python_executable: None,
        in_memory_db: true,
        ephemeral_secrets: true,
    };
    let services = AppServices::boot(config)?;

    if let Ok(mut guard) = services.dictionary.write() {
        *guard = build_synthetic_dictionary();
    }

    let collection_id = seed_collection(&services)?;
    let (nsfw_sha, run_id) = seed_nsfw_asset_and_run(&services)?;

    let lora_project = "alice-lora".to_owned();
    services.training.create_project(
        &Principal::Owner,
        &CreateProjectRequest {
            name: lora_project.clone(),
            preset: LoraPreset::Locon,
            base_model: "base.safetensors".to_owned(),
            prediction_type: PredictionType::Eps,
            trigger_word: "alice_char".to_owned(),
            config: LoraProjectConfig::default(),
        },
    )?;
    services.training.upsert_item(
        &Principal::Owner,
        &lora_project,
        &UpsertItemRequest {
            sha256: nsfw_sha.clone(),
            group_folder: "main".to_owned(),
            caption_override: Some("alice_char, 1girl".to_owned()),
            excluded: false,
            mask_rects: Vec::new(),
        },
    )?;

    let minted = services.auth.mint_token(
        "mcp-test-agent",
        vec![
            AgentCapability::MetaRead,
            AgentCapability::SceneRead,
            AgentCapability::ScenePropose,
            AgentCapability::RunRead,
            AgentCapability::AssetRead,
            AgentCapability::LoraRead,
            AgentCapability::LoraWrite,
            AgentCapability::ComputeRead,
        ],
        None,
    )?;

    Ok(TestFixture {
        _tmp: tmp,
        services,
        collection_id,
        run_id,
        nsfw_sha,
        lora_project,
        agent_token: minted.token,
        agent_token_id: minted.summary.id,
    })
}

pub async fn spawn_mcp_http_server(
    services: Arc<AppServices>,
) -> Result<String, Box<dyn std::error::Error>> {
    let auth_services = Arc::clone(&services);
    let auth_layer = middleware::from_fn(move |mut req: Request<Body>, next: Next| {
        let services = Arc::clone(&auth_services);
        async move {
            let bearer = req
                .headers()
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("Bearer "))
                .map(str::trim);
            if let Some(tok) = bearer {
                if tok == OWNER_TOKEN {
                    req.extensions_mut().insert(Principal::Owner);
                } else if let Ok(principal) = services.auth.verify_token(tok) {
                    req.extensions_mut().insert(principal);
                }
            }
            next.run(req).await
        }
    });

    let mcp_service = build_mcp_http_service(services);
    let app = Router::new()
        .nest_service("/mcp", mcp_service)
        .layer(auth_layer);

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok(format!("http://{addr}/mcp"))
}

pub struct McpHttpClient {
    http: reqwest::Client,
    url: String,
    bearer: Option<String>,
    session_id: Option<String>,
    next_id: u64,
}

impl McpHttpClient {
    pub fn new(url: String, bearer: Option<String>) -> Self {
        Self {
            http: reqwest::Client::new(),
            url,
            bearer,
            session_id: None,
            next_id: 1,
        }
    }

    pub async fn post_rpc(&mut self, body: Value) -> Result<Value, Box<dyn std::error::Error>> {
        let mut req = self
            .http
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(tok) = &self.bearer {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }
        if let Some(sid) = &self.session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        let resp = req.json(&body).send().await?;
        assert_eq!(resp.status(), StatusCode::OK, "unexpected HTTP status");
        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
        {
            self.session_id = Some(sid.to_owned());
        }
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let text = resp.text().await?;
        if content_type.contains("text/event-stream") {
            let data_line = text
                .lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .map(str::trim)
                .rfind(|s| !s.is_empty())
                .ok_or_else(|| format!("empty SSE payload: {text}"))?;
            Ok(serde_json::from_str(data_line)?)
        } else {
            Ok(serde_json::from_str(&text)?)
        }
    }

    pub async fn initialize(&mut self) -> Result<Value, Box<dyn std::error::Error>> {
        let id = self.next_id;
        self.next_id += 1;
        let init_resp = self
            .post_rpc(json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": { "name": "mcp-test-client", "version": "1.0.0" }
                }
            }))
            .await?;

        let mut notif = self
            .http
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if let Some(tok) = &self.bearer {
            notif = notif.header("Authorization", format!("Bearer {tok}"));
        }
        if let Some(sid) = &self.session_id {
            notif = notif.header("Mcp-Session-Id", sid);
        }
        let _ = notif
            .json(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            }))
            .send()
            .await?;
        Ok(init_resp)
    }

    pub async fn list_tools(&mut self) -> Result<Value, Box<dyn std::error::Error>> {
        let id = self.next_id;
        self.next_id += 1;
        self.post_rpc(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/list",
            "params": {}
        }))
        .await
    }

    pub async fn call_tool(
        &mut self,
        name: &str,
        arguments: Value,
    ) -> Result<Value, Box<dyn std::error::Error>> {
        let id = self.next_id;
        self.next_id += 1;
        self.post_rpc(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": name,
                "arguments": arguments
            }
        }))
        .await
    }
}

pub fn extract_tool_json(rpc_resp: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let result = rpc_resp
        .get("result")
        .ok_or_else(|| format!("expected result in {rpc_resp}"))?;
    if let Some(structured) = result.get("structuredContent") {
        return Ok(structured.clone());
    }
    let text = result["content"][0]["text"]
        .as_str()
        .ok_or_else(|| format!("missing text content in {rpc_resp}"))?;
    Ok(serde_json::from_str(text)?)
}
