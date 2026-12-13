use reqwest::Method;
use serde_json::{Value, json};
use tempfile::tempdir;
use uuid::Uuid;
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalPatch, AgentProposalStatus, ApplyProposalResponse,
    AuthWhoamiResponse, BatchCreateProposalsPayload, BatchCreateProposalsResponse,
    BatchResolveProposalsPayload, BatchResolveProposalsResponse, CreateProposalPayload,
    MediaPolicy, ResourceKind, StoredCollection,
};

use crate::common::{
    OWNER_TOKEN, make_jpeg_bytes, make_png_64, sample_collection, spawn_server,
    spawn_server_with_spa,
};

#[tokio::test]
async fn health_cookie_session_and_query_token_rejection() {
    let srv = spawn_server().await;

    let health = srv.get_raw("/health").await;
    assert_eq!(health.status(), 200);
    assert!(health.headers().contains_key("server-timing"));
    assert_eq!(health.headers()["x-content-type-options"], "nosniff");
    assert_eq!(health.headers()["x-frame-options"], "DENY");
    let body: Value = health.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["apiVersion"], 2);

    assert_eq!(srv.get_raw("/api/system/info").await.status(), 401);
    assert_eq!(
        srv.get_raw(&format!("/api/system/info?token={OWNER_TOKEN}"))
            .await
            .status(),
        401
    );

    let bad_sess = srv
        .client
        .post(format!("{}/api/auth/session", srv.base_url))
        .json(&json!({ "token": "wrong" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_sess.status(), 401);

    let ok_sess = srv
        .client
        .post(format!("{}/api/auth/session", srv.base_url))
        .json(&json!({ "token": OWNER_TOKEN }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_sess.status(), 200);
    let set_cookie = ok_sess.headers()["set-cookie"].to_str().unwrap().to_owned();
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Strict"));
    let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();

    let info: Value = srv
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
    assert!(info.get("dataDir").and_then(Value::as_str).is_some());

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

#[tokio::test]
async fn cors_preflight_allows_patch_and_cache_control() {
    let srv = spawn_server().await;
    let resp = srv
        .client
        .request(Method::OPTIONS, format!("{}/api/events", srv.base_url))
        .header("origin", "http://tauri.localhost")
        .header("access-control-request-method", "PATCH")
        .header(
            "access-control-request-headers",
            "authorization, cache-control, x-trace-id",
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
    assert!(allow_headers.contains("x-trace-id"));

    let actual = srv
        .client
        .get(format!("{}/health", srv.base_url))
        .header("origin", "http://tauri.localhost")
        .send()
        .await
        .unwrap();
    assert_eq!(actual.status(), 200);
    let expose_headers = actual
        .headers()
        .get("access-control-expose-headers")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    assert!(expose_headers.contains("x-trace-id"));
}

#[tokio::test]
async fn owner_vs_agent_redaction_grants_and_scene_proposal_application() {
    let srv = spawn_server().await;
    let agent = srv
        .mint_agent(
            "scene-agent",
            vec![
                AgentCapability::MetaRead,
                AgentCapability::SceneRead,
                AgentCapability::ScenePropose,
            ],
        )
        .await;

    let agent_info = srv.get_ok("/api/system/info", &agent.token).await;
    assert_eq!(agent_info["principal"]["kind"], "agent");
    assert!(agent_info.get("dataDir").is_none());
    assert!(agent_info.get("repoRoot").is_none());

    let cid = Uuid::new_v4().to_string();
    let sid = Uuid::new_v4().to_string();
    let _: StoredCollection = srv
        .post_json(
            "/api/studio/collections",
            OWNER_TOKEN,
            &sample_collection(&cid, &sid),
        )
        .await;

    let denied = srv
        .req(
            Method::GET,
            &format!("/api/studio/collections/{cid}"),
            &agent.token,
            None,
        )
        .await;
    assert_eq!(denied.status(), 403);
    let err_json: Value = denied.json().await.unwrap();
    assert_eq!(err_json["code"], "GRANT_REQUIRED");
    assert_eq!(err_json["details"]["resourceKind"], "collection");

    srv.grant(
        &agent.summary.id,
        ResourceKind::Collection,
        &cid,
        AccessLevel::Propose,
        MediaPolicy::MetadataOnly,
    )
    .await;

    let _: StoredCollection = srv
        .get_json(&format!("/api/studio/collections/{cid}"), &agent.token)
        .await;

    let prop: Value = srv
        .post_json(
            "/api/auth/proposals",
            &agent.token,
            &CreateProposalPayload {
                resource_kind: ResourceKind::Collection,
                resource_id: cid.clone(),
                summary: "Polish lighting".to_owned(),
                patch: AgentProposalPatch::PatchScene {
                    scene_id: Some(sid),
                    collection_title: Some("Polished Collection".to_owned()),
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
    let prop_id = prop["id"].as_str().unwrap();

    let agent_apply = srv
        .req(
            Method::POST,
            &format!("/api/auth/proposals/{prop_id}/apply"),
            &agent.token,
            None,
        )
        .await;
    assert_eq!(agent_apply.status(), 403);

    let applied: ApplyProposalResponse = srv
        .post_empty(&format!("/api/auth/proposals/{prop_id}/apply"), OWNER_TOKEN)
        .await;
    assert_eq!(applied.proposal.status, AgentProposalStatus::Applied);
    let updated_col = applied.collection.expect("expected persisted collection");
    assert_eq!(updated_col.collection.title, "Polished Collection");
    assert_eq!(updated_col.collection.scenes[0].title, "Golden Hour Scene");

    let persisted: StoredCollection = srv
        .get_json(&format!("/api/studio/collections/{cid}"), OWNER_TOKEN)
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
async fn apply_proposal_rejects_mismatched_patch_and_keeps_pending() {
    let srv = spawn_server().await;
    let cid = Uuid::new_v4().to_string();
    let sid = Uuid::new_v4().to_string();
    let _: StoredCollection = srv
        .post_json(
            "/api/studio/collections",
            OWNER_TOKEN,
            &sample_collection(&cid, &sid),
        )
        .await;

    let agent = srv
        .mint_agent("mismatch-agent", vec![AgentCapability::ScenePropose])
        .await;
    srv.grant(
        &agent.summary.id,
        ResourceKind::Collection,
        &cid,
        AccessLevel::Propose,
        MediaPolicy::MetadataOnly,
    )
    .await;

    // Mismatched patch variant: SetCaptionOverride against ResourceKind::Collection.
    let prop: Value = srv
        .post_json(
            "/api/auth/proposals",
            &agent.token,
            &CreateProposalPayload {
                resource_kind: ResourceKind::Collection,
                resource_id: cid,
                summary: "Mismatched patch".to_owned(),
                patch: AgentProposalPatch::SetCaptionOverride {
                    project_name: "p".to_owned(),
                    sha256: "a".repeat(64),
                    caption_override: "wrong target".to_owned(),
                },
            },
        )
        .await;
    let prop_id = prop["id"].as_str().unwrap();

    let resp = srv
        .req(
            Method::POST,
            &format!("/api/auth/proposals/{prop_id}/apply"),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(resp.status(), 400);

    let stored = srv.services.auth.get_proposal(prop_id).unwrap().unwrap();
    assert_eq!(stored.status, AgentProposalStatus::Pending);
}

#[tokio::test]
async fn spa_deep_links_return_200_and_unknown_api_returns_404() {
    let spa_holder = tempdir().unwrap();
    let spa_dir = spa_holder.path().join("dist");
    std::fs::create_dir_all(&spa_dir).unwrap();
    std::fs::write(spa_dir.join("index.html"), "<!doctype html><div>spa</div>").unwrap();

    let srv = spawn_server_with_spa(Some(spa_dir)).await;

    let spa_resp = srv.get_raw("/hub/compute").await;
    assert_eq!(spa_resp.status(), 200);
    assert!(spa_resp.text().await.unwrap().contains("<div>spa</div>"));

    let missing_api = srv
        .req(Method::GET, "/api/nonexistent", OWNER_TOKEN, None)
        .await;
    assert_eq!(missing_api.status(), 404);
}

#[tokio::test]
async fn agent_whoami_and_batch_caption_proposals_roundtrip() {
    let srv = spawn_server().await;
    let _: Value = srv
        .post_json(
            "/api/lora/projects",
            OWNER_TOKEN,
            &json!({
                "name": "batch-proj",
                "preset": "locon",
                "baseModel": "waiIllustriousSDXL_v170.safetensors",
                "predictionType": "eps",
                "triggerWord": "mychar"
            }),
        )
        .await;

    let agent = srv
        .mint_agent(
            "lora-reviewer",
            vec![
                AgentCapability::MetaRead,
                AgentCapability::LoraRead,
                AgentCapability::LoraWrite,
            ],
        )
        .await;
    srv.grant(
        &agent.summary.id,
        ResourceKind::LoraProject,
        "batch-proj",
        AccessLevel::Propose,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    let me: AuthWhoamiResponse = srv.get_json("/api/auth/whoami", &agent.token).await;
    assert_eq!(me.token_name.as_deref(), Some("lora-reviewer"));
    assert_eq!(me.grants.len(), 1);
    assert_eq!(me.grants[0].resource_id, "batch-proj");
    assert!(!me.endpoints.is_empty());

    let owner_me: AuthWhoamiResponse = srv.get_json("/api/auth/whoami", OWNER_TOKEN).await;
    assert!(owner_me.principal.is_owner());
    assert!(owner_me.token_name.is_none());

    let sha1 = srv
        .services
        .assets
        .import_bytes(&make_png_64())
        .unwrap()
        .sha256;
    let sha2 = srv
        .services
        .assets
        .import_bytes(&make_jpeg_bytes())
        .unwrap()
        .sha256;
    let _: Value = srv
        .post_json(
            "/api/lora/projects/batch-proj/items/batch",
            OWNER_TOKEN,
            &json!({
                "items": [
                    { "sha256": sha1, "groupFolder": "default" },
                    { "sha256": sha2, "groupFolder": "default" }
                ]
            }),
        )
        .await;

    let batch_created: BatchCreateProposalsResponse = srv
        .post_json(
            "/api/auth/proposals/batch",
            &agent.token,
            &BatchCreateProposalsPayload {
                proposals: vec![
                    CreateProposalPayload {
                        resource_kind: ResourceKind::LoraProject,
                        resource_id: "batch-proj".to_owned(),
                        summary: "Item 1".to_owned(),
                        patch: AgentProposalPatch::SetCaptionOverride {
                            project_name: "batch-proj".to_owned(),
                            sha256: sha1.clone(),
                            caption_override: "mychar, 1girl".to_owned(),
                        },
                    },
                    CreateProposalPayload {
                        resource_kind: ResourceKind::LoraProject,
                        resource_id: "batch-proj".to_owned(),
                        summary: "Item 2".to_owned(),
                        patch: AgentProposalPatch::SetCaptionOverride {
                            project_name: "batch-proj".to_owned(),
                            sha256: sha2.clone(),
                            caption_override: "mychar, 1girl, smile".to_owned(),
                        },
                    },
                ],
            },
        )
        .await;
    assert_eq!(batch_created.proposals.len(), 2);
    let ids: Vec<String> = batch_created
        .proposals
        .iter()
        .map(|p| p.id.clone())
        .collect();

    let agent_apply_batch = srv
        .req(
            Method::POST,
            "/api/auth/proposals/batch-apply",
            &agent.token,
            Some(json!({ "proposalIds": ids })),
        )
        .await;
    assert_eq!(agent_apply_batch.status(), 403);

    let applied: BatchResolveProposalsResponse = srv
        .post_json(
            "/api/auth/proposals/batch-apply",
            OWNER_TOKEN,
            &BatchResolveProposalsPayload {
                proposal_ids: vec![ids[0].clone()],
            },
        )
        .await;
    assert_eq!(applied.resolved_count, 1);

    let discarded: BatchResolveProposalsResponse = srv
        .post_json(
            "/api/auth/proposals/batch-discard",
            OWNER_TOKEN,
            &BatchResolveProposalsPayload {
                proposal_ids: vec![ids[1].clone()],
            },
        )
        .await;
    assert_eq!(discarded.resolved_count, 1);

    let detail: Value = srv
        .get_json("/api/lora/projects/batch-proj", OWNER_TOKEN)
        .await;
    let items = detail["items"].as_array().unwrap();
    let cap1 = items
        .iter()
        .find(|i| i["sha256"].as_str() == Some(&sha1))
        .unwrap()["captionOverride"]
        .as_str();
    assert_eq!(cap1, Some("mychar, 1girl"));
}

#[tokio::test]
async fn http_and_cli_agent_calls_record_audit_and_owner_can_purge() {
    let srv = spawn_server().await;
    let minted = srv
        .mint_agent(
            "audit-agent",
            vec![AgentCapability::MetaRead, AgentCapability::LoraRead],
        )
        .await;

    let whoami: Value = srv.get_json("/api/auth/whoami", &minted.token).await;
    assert_eq!(whoami["tokenName"], "audit-agent");

    let cli_resp = srv
        .client
        .get(format!("{}/api/lora/projects", srv.base_url))
        .header("authorization", format!("Bearer {}", minted.token))
        .header("x-workbench-transport", "cli")
        .send()
        .await
        .unwrap();
    assert_eq!(cli_resp.status(), 200);

    let denied_resp = srv
        .req(Method::GET, "/api/auth/tokens", &minted.token, None)
        .await;
    assert_eq!(denied_resp.status(), 403);

    let audit_rows: Value = srv.get_json("/api/auth/audit?limit=10", OWNER_TOKEN).await;
    let entries = audit_rows.as_array().unwrap();
    assert!(entries.len() >= 3);
    assert!(entries.iter().any(|e| {
        e["transport"] == "http"
            && e["action"] == "GET /api/auth/whoami"
            && e["decision"] == "allow"
    }));
    assert!(entries.iter().any(|e| {
        e["transport"] == "cli"
            && e["action"] == "GET /api/lora/projects"
            && e["resourceKind"] == "loraProject"
            && e["decision"] == "allow"
    }));
    assert!(entries.iter().any(|e| {
        e["transport"] == "http" && e["action"] == "GET /api/auth/tokens" && e["decision"] == "deny"
    }));

    assert_eq!(
        srv.req(Method::DELETE, "/api/auth/audit", &minted.token, None)
            .await
            .status(),
        403
    );
    let cleared: Value = srv
        .ok(Method::DELETE, "/api/auth/audit", OWNER_TOKEN, None)
        .await;
    assert!(cleared["deleted"].as_u64().unwrap() >= 3);
    let after_clear: Value = srv.get_json("/api/auth/audit?limit=10", OWNER_TOKEN).await;
    assert_eq!(after_clear.as_array().unwrap().len(), 0);

    let _ = srv
        .ok(
            Method::DELETE,
            &format!("/api/auth/tokens/{}", minted.summary.id),
            OWNER_TOKEN,
            None,
        )
        .await;
    let purged: Value = srv
        .ok(
            Method::DELETE,
            "/api/auth/tokens/revoked",
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(purged["deleted"], 1);
}

#[tokio::test]
async fn trace_id_propagation_and_settings_audience_filtering() {
    let srv = spawn_server().await;

    // 1. x-trace-id is echoed in response headers and injected into ApiError.traceId
    let resp = srv
        .client
        .get(format!("{}/api/unknown-route-check", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .header("x-trace-id", "trace-m3-check-42")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    assert_eq!(resp.headers()["x-trace-id"], "trace-m3-check-42");
    let err_json: Value = resp.json().await.unwrap();
    assert_eq!(err_json["traceId"], "trace-m3-check-42");

    // 2. Settings schema and values enforce Principal audience, and Owner rejects internal writes
    let agent = srv
        .mint_agent("settings-reader", vec![AgentCapability::MetaRead])
        .await;
    let owner_schema = srv.get_ok("/api/settings/schema", OWNER_TOKEN).await;
    assert!(
        owner_schema["categories"]["runtime"]
            .get("localComfyPort")
            .is_some()
    );
    assert!(
        owner_schema["categories"]["runtime"]
            .get("comfyConnectTimeoutSecs")
            .is_none()
    );
    assert!(
        owner_schema["categories"]["appearance"]
            .get("palette")
            .is_some()
    );

    let agent_schema = srv.get_ok("/api/settings/schema", &agent.token).await;
    assert!(
        agent_schema["categories"]["appearance"]
            .get("locale")
            .is_some()
    );
    assert!(
        agent_schema["categories"]["appearance"]
            .get("palette")
            .is_none()
    );

    let agent_vals = srv.get_ok("/api/settings", &agent.token).await;
    assert!(agent_vals.get("locale").is_some());
    assert!(agent_vals.get("palette").is_none());

    let no_caps = srv.mint_agent("settings-none", vec![]).await;
    assert_eq!(
        srv.req(Method::GET, "/api/settings/schema", &no_caps.token, None)
            .await
            .status(),
        403
    );
    assert_eq!(
        srv.req(Method::GET, "/api/settings", &no_caps.token, None)
            .await
            .status(),
        403
    );

    let internal_write = srv
        .req(
            Method::PUT,
            "/api/settings",
            OWNER_TOKEN,
            Some(json!({ "localComfyPort": "9999" })),
        )
        .await;
    assert!(internal_write.status().is_client_error());
}
