#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;

use reqwest::Client;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use tempfile::tempdir;
use tokio::net::TcpListener;
use uuid::Uuid;
use workbench_api::{ApiConfig, build_router};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalPatch, AgentProposalStatus, ApplyProposalResponse,
    CalibrationOverridePayload, ColorCalibrationWorkspace, CreateGrantPayload,
    CreateLoraProjectPayload, CreateProposalPayload, CustomTagsResponse, DeleteMediaFileResponse,
    JobApprovePayload, JobKind, JobPayload, JobSnapshot, JobStatus, LoraPreset, LoraProjectConfig,
    MediaPolicy, MintTokenRequest, MintTokenResponse, NsfwCheckResponse, PredictionType,
    PromptCollection, PromptScene, ResourceKind, RevokeAllTokensResponse, SceneOverride,
    StoredCollection, StudioMediaListResponse, TagSection, TagToken, WhitelistTagRequest,
    WhitelistTagResponse,
};
use workbench_core::{AppServices, CoreBootstrapConfig};
use workbench_platform::jobs::EnqueueJobRequest;
use workbench_workflows::{CollectionShared, ModelBinding};

const OWNER_TOKEN: &str = "owner-secret-token-for-wave2-typed-fixes-888888";

fn make_jpeg_bytes() -> Vec<u8> {
    let img = image::RgbImage::from_pixel(32, 32, image::Rgb([220, 180, 160]));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Jpeg).unwrap();
    buf.into_inner()
}

struct TestServer {
    _dir: tempfile::TempDir,
    base_url: String,
    services: Arc<AppServices>,
    client: Client,
}

impl TestServer {
    async fn post_json<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        auth: &str,
        body: &B,
    ) -> R {
        self.client
            .post(format!("{}{path}", self.base_url))
            .header("authorization", auth)
            .json(body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn send_empty<R: DeserializeOwned>(
        &self,
        method: reqwest::Method,
        path: &str,
        auth: &str,
    ) -> R {
        self.client
            .request(method, format!("{}{path}", self.base_url))
            .header("authorization", auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn post_empty<R: DeserializeOwned>(&self, path: &str, auth: &str) -> R {
        self.send_empty(reqwest::Method::POST, path, auth).await
    }

    async fn get_json<R: DeserializeOwned>(&self, path: &str, auth: &str) -> R {
        self.send_empty(reqwest::Method::GET, path, auth).await
    }

    async fn delete_json<R: DeserializeOwned>(&self, path: &str, auth: &str) -> R {
        self.send_empty(reqwest::Method::DELETE, path, auth).await
    }

    async fn mint_agent(&self, name: &str, caps: Vec<AgentCapability>) -> MintTokenResponse {
        let owner_auth = format!("Bearer {OWNER_TOKEN}");
        self.post_json(
            "/api/auth/tokens",
            &owner_auth,
            &MintTokenRequest {
                name: name.to_owned(),
                capabilities: caps,
                expires_at: None,
            },
        )
        .await
    }
}

async fn spawn_server() -> TestServer {
    let dir = tempdir().unwrap();
    let cfg = CoreBootstrapConfig {
        data_dir: dir.path().to_path_buf(),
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
    TestServer {
        _dir: dir,
        base_url: format!("http://{addr}"),
        services,
        client,
    }
}

fn sample_collection(cid: &str, sid: &str) -> PromptCollection {
    PromptCollection {
        kind: "prompt-ide.collection".to_owned(),
        schema_version: 2,
        id: cid.to_owned(),
        title: "Original Collection".to_owned(),
        base_preset_id: None,
        workflow_name: None,
        model_binding: ModelBinding::default(),
        workflow_params: None,
        shared: CollectionShared::default(),
        active_scene_id: Some(sid.to_owned()),
        scene_folders: None,
        scenes: vec![PromptScene {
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
        }],
        lint_enabled: true,
        default_scene_sections: Vec::new(),
    }
}

#[tokio::test]
async fn patch_scene_proposal_applies_server_side_and_persists_in_sqlite() {
    let srv = spawn_server().await;
    let owner_auth = format!("Bearer {OWNER_TOKEN}");
    let cid = Uuid::new_v4().to_string();
    let sid = Uuid::new_v4().to_string();

    let _: StoredCollection = srv
        .post_json(
            "/api/studio/collections",
            &owner_auth,
            &sample_collection(&cid, &sid),
        )
        .await;

    let agent = srv
        .mint_agent(
            "scene-agent",
            vec![AgentCapability::SceneRead, AgentCapability::ScenePropose],
        )
        .await;
    let agent_auth = format!("Bearer {}", agent.token);
    let _: serde_json::Value = srv
        .post_json(
            "/api/auth/grants",
            &owner_auth,
            &CreateGrantPayload {
                token_id: agent.summary.id,
                resource_kind: ResourceKind::Collection,
                resource_id: cid.clone(),
                access_level: AccessLevel::Propose,
                media_policy: MediaPolicy::MetadataOnly,
                expires_at: None,
            },
        )
        .await;

    let proposal: serde_json::Value = srv
        .post_json(
            "/api/auth/proposals",
            &agent_auth,
            &CreateProposalPayload {
                resource_kind: ResourceKind::Collection,
                resource_id: cid.clone(),
                summary: "Polish lighting".to_owned(),
                patch: AgentProposalPatch::PatchScene {
                    scene_id: Some(sid),
                    collection_title: None,
                    title: Some("Golden Hour Scene".to_owned()),
                    section_title: Some("Lighting".to_owned()),
                    sections: None,
                    positive: None,
                    add_tokens: Some(vec!["golden_hour".to_owned(), "sunbeams".to_owned()]),
                    remove_tokens: Some(vec!["dim_light".to_owned()]),
                    negative: None,
                    add_negative: Some(vec!["worst_quality".to_owned()]),
                },
            },
        )
        .await;
    let prop_id = proposal["id"].as_str().unwrap();

    let applied: ApplyProposalResponse = srv
        .post_empty(&format!("/api/auth/proposals/{prop_id}/apply"), &owner_auth)
        .await;
    assert_eq!(applied.proposal.status, AgentProposalStatus::Applied);
    let updated_col = applied.collection.expect("expected persisted collection");
    assert_eq!(updated_col.collection.scenes[0].title, "Golden Hour Scene");

    let persisted: StoredCollection = srv
        .get_json(&format!("/api/studio/collections/{cid}"), &owner_auth)
        .await;
    let raws: Vec<&str> = persisted.collection.scenes[0].sections[0]
        .tokens
        .iter()
        .map(|t| t.raw.as_str())
        .collect();
    assert!(raws.contains(&"1girl"));
    assert!(raws.contains(&"golden_hour"));
    assert!(raws.contains(&"sunbeams"));
    assert!(!raws.contains(&"dim_light"));
    assert_eq!(
        persisted.collection.scenes[0].negative[0].raw,
        "worst_quality"
    );
}

#[tokio::test]
async fn custom_tags_whitelist_revoke_all_and_job_rejection_reason_work() {
    let srv = spawn_server().await;
    let owner_auth = format!("Bearer {OWNER_TOKEN}");
    let agent = srv
        .mint_agent("dict-agent", vec![AgentCapability::MetaRead])
        .await;
    let agent_auth = format!("Bearer {}", agent.token);

    let wl: WhitelistTagResponse = srv
        .post_json(
            "/api/dictionary/whitelist",
            &owner_auth,
            &WhitelistTagRequest {
                tag: "starlight_ribbon".to_owned(),
                category: Some("general".to_owned()),
                translation: Some("星光丝带".to_owned()),
            },
        )
        .await;
    assert!(wl.ok && wl.tag == "starlight_ribbon" && wl.entry_count >= 1);

    let owner_custom: CustomTagsResponse = srv
        .get_json("/api/dictionary/custom-tags", &owner_auth)
        .await;
    assert!(owner_custom.directory.is_some());
    assert!(owner_custom.entries.iter().any(|e| {
        e.canonical == "starlight_ribbon" && e.translation.as_deref() == Some("星光丝带")
    }));

    let agent_custom: CustomTagsResponse = srv
        .get_json("/api/dictionary/custom-tags", &agent_auth)
        .await;
    assert!(agent_custom.directory.is_none());

    let revoke_raw: serde_json::Value = srv
        .post_empty("/api/auth/tokens/revoke-all", &owner_auth)
        .await;
    assert!(revoke_raw.get("revokedCount").is_none());
    let revoke_typed: RevokeAllTokensResponse = serde_json::from_value(revoke_raw).unwrap();
    assert_eq!(revoke_typed.revoked, 1);

    let pending = srv
        .services
        .jobs
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ColabUp,
            label: "Expensive GPU".to_owned(),
            origin_principal_id: "tok-1".to_owned(),
            resource_ref: None,
            payload: JobPayload::LocalSync,
            requires_approval: true,
        })
        .unwrap();
    let rejected: JobSnapshot = srv
        .post_json(
            &format!("/api/jobs/{}/approve", pending.id),
            &owner_auth,
            &JobApprovePayload {
                approved: false,
                reason: Some("GPU quota low".to_owned()),
            },
        )
        .await;
    assert_eq!(rejected.status, JobStatus::Cancelled);
    assert_eq!(rejected.error.as_deref(), Some("GPU quota low"));
}

#[tokio::test]
async fn media_mime_ext_delete_remote_view_and_nsfw_check_work() {
    let srv = spawn_server().await;
    let owner_auth = format!("Bearer {OWNER_TOKEN}");
    let agent = srv
        .mint_agent("media-agent", vec![AgentCapability::MetaRead])
        .await;
    let agent_auth = format!("Bearer {}", agent.token);

    let remote_agent = srv
        .client
        .get(format!(
            "{}/api/studio/media/remote-view?scope=output&path=test.png",
            srv.base_url
        ))
        .header("authorization", &agent_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(remote_agent.status(), 403);

    let jpeg_sha = srv
        .services
        .assets
        .import_bytes(&make_jpeg_bytes())
        .unwrap()
        .sha256;
    let gallery: StudioMediaListResponse = srv
        .get_json("/api/studio/media/images?source=stored", &owner_auth)
        .await;
    assert_eq!(gallery.items.len(), 1);
    assert!(
        Path::new(&gallery.items[0].name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("jpg"))
    );

    srv.services
        .assets
        .set_nsfw_verdict(&jpeg_sha, true, "explicit", 0.99, "pixai")
        .unwrap();
    let check_raw: serde_json::Value = srv
        .post_json(
            "/api/vision/nsfw/check",
            &owner_auth,
            &json!({ "shas": [jpeg_sha] }),
        )
        .await;
    assert!(check_raw.get("enqueuedJobId").is_none());
    let check: NsfwCheckResponse = serde_json::from_value(check_raw).unwrap();
    let verdict = check.results[&jpeg_sha].as_ref().unwrap();
    assert!(verdict.is_nsfw && verdict.source == "pixai");

    let del: DeleteMediaFileResponse = srv
        .delete_json(
            &format!("/api/studio/media/file?sha256={jpeg_sha}"),
            &owner_auth,
        )
        .await;
    assert!(del.ok && del.deleted);
    assert!(
        srv.services
            .assets
            .nsfw_verdict(&jpeg_sha)
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn calibration_batch_override_and_auto_train_work() {
    let srv = spawn_server().await;
    let owner_auth = format!("Bearer {OWNER_TOKEN}");
    let agent = srv
        .mint_agent(
            "lora-agent",
            vec![AgentCapability::LoraRead, AgentCapability::LoraWrite],
        )
        .await;
    let agent_auth = format!("Bearer {}", agent.token);
    let jpeg_sha = srv
        .services
        .assets
        .import_bytes(&make_jpeg_bytes())
        .unwrap()
        .sha256;

    let _: serde_json::Value = srv
        .post_json(
            "/api/lora/projects",
            &owner_auth,
            &CreateLoraProjectPayload {
                name: "batch-cal".to_owned(),
                preset: LoraPreset::Lora,
                base_model: "base.safetensors".to_owned(),
                prediction_type: Some(PredictionType::Eps),
                trigger_word: "batch_v1".to_owned(),
                config: LoraProjectConfig::default(),
            },
        )
        .await;
    let _ = srv
        .client
        .put(format!(
            "{}/api/lora/projects/batch-cal/items/{jpeg_sha}",
            srv.base_url
        ))
        .header("authorization", &owner_auth)
        .json(&json!({ "groupFolder": "main", "captionOverride": "batch_v1, 1girl" }))
        .send()
        .await
        .unwrap();

    let mut overrides = BTreeMap::new();
    overrides.insert(jpeg_sha, Some("night_dim".to_owned()));
    let cal_ws: ColorCalibrationWorkspace = srv
        .post_json(
            "/api/lora/projects/batch-cal/calibration/override",
            &owner_auth,
            &CalibrationOverridePayload {
                rel_path: None,
                sha256: None,
                regime: None,
                overrides,
                strategy: Some("semantic".to_owned()),
                cluster_count: None,
            },
        )
        .await;
    assert_eq!(cal_ws.profile.override_count, 1);

    let _: serde_json::Value = srv
        .post_json(
            "/api/auth/grants",
            &owner_auth,
            &CreateGrantPayload {
                token_id: agent.summary.id,
                resource_kind: ResourceKind::LoraProject,
                resource_id: "batch-cal".to_owned(),
                access_level: AccessLevel::Run,
                media_policy: MediaPolicy::SafeImagesOnly,
                expires_at: None,
            },
        )
        .await;
    let auto_job: JobSnapshot = srv
        .post_json(
            "/api/lora/projects/batch-cal/colab/auto-train",
            &agent_auth,
            &json!({}),
        )
        .await;
    assert_eq!(auto_job.status, JobStatus::AwaitingApproval);
    let stored_payload = srv.services.jobs.payload(&auto_job.id).unwrap().unwrap();
    assert!(matches!(
        stored_payload,
        JobPayload::ColabTrain(req) if req.auto_deploy
    ));
}
