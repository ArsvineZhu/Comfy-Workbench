use std::collections::BTreeMap;
use std::fs;

use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;
use workbench_contracts::{
    AccessLevel, AgentCapability, MediaPolicy, Principal, ResourceKind, SubmitGenerationRequest,
};
use workbench_generation::ComfyTarget;

use crate::common::{OWNER_TOKEN, make_collection, spawn_server};

#[tokio::test]
async fn fonts_and_collections_bundle_export_import() {
    let srv = spawn_server().await;

    let fonts = srv.get_ok("/api/system/fonts", OWNER_TOKEN).await;
    assert!(fonts["fonts"].is_array());

    let cid = Uuid::new_v4().to_string();
    let _: Value = srv
        .post_json(
            "/api/studio/collections",
            OWNER_TOKEN,
            &make_collection(cid.clone(), "Bundle Source"),
        )
        .await;

    let bundle = srv
        .post_ok(
            "/api/studio/collections/export",
            OWNER_TOKEN,
            json!({ "presetIds": [], "collectionIds": [cid] }),
        )
        .await;
    assert_eq!(bundle["kind"], "prompt-ide.bundle");

    let imported = srv
        .post_ok(
            "/api/studio/collections/import",
            OWNER_TOKEN,
            json!({ "bundle": bundle, "collisions": "copy" }),
        )
        .await;
    assert_eq!(imported["imported"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn cancel_batch_enforces_agent_access_and_returns_updated_summary() {
    let srv = spawn_server().await;
    let readonly_agent = srv
        .mint_agent("readonly-gen", vec![AgentCapability::MetaRead])
        .await;
    let other_runner = srv
        .mint_agent("other-runner", vec![AgentCapability::RunSubmit])
        .await;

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
            json!({ "nodes": [], "links": [] }),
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

    // Read-only agent and non-originator runner must both be rejected with 403.
    let ro_resp = srv
        .req(
            Method::POST,
            &format!("/api/batches/{}/cancel", batch.id),
            &readonly_agent.token,
            None,
        )
        .await;
    assert_eq!(ro_resp.status(), 403);

    let other_resp = srv
        .req(
            Method::POST,
            &format!("/api/batches/{}/cancel", batch.id),
            &other_runner.token,
            None,
        )
        .await;
    assert_eq!(other_resp.status(), 403);

    let resp = srv
        .ok(
            Method::POST,
            &format!("/api/batches/{}/cancel", batch.id),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(resp["cancelled"], true);
    assert_eq!(resp["batchId"], batch.id);
    assert_eq!(resp["batch"]["id"], batch.id);
    assert_eq!(resp["batch"]["items"][0]["status"], "cancelled");

    for path in [
        "/api/runs?detail=true",
        "/api/batches",
        "/api/batches/current",
    ] {
        let r = srv.req(Method::GET, path, OWNER_TOKEN, None).await;
        assert_eq!(r.status(), 200);
    }

    let del_agent = srv
        .req(
            Method::DELETE,
            "/api/runs/nonexistent",
            &readonly_agent.token,
            None,
        )
        .await;
    assert_eq!(del_agent.status(), 403);
}

#[tokio::test]
async fn agent_blocked_on_non_local_generation_and_workflow_schema_sanitized() {
    let srv = spawn_server().await;
    let wf_dir = srv.repo_root().join("workflows");
    fs::create_dir_all(&wf_dir).unwrap();
    let sample_wf = json!({
        "nodes": [
            {
                "id": 1,
                "type": "LoadImage",
                "title": "Reference Image",
                "widgets_values": ["secret_ref_photo.png", "image"],
                "properties": { "image": "secret_ref_photo.png" }
            },
            {
                "id": 2,
                "type": "PromptIDE",
                "title": "Prompt",
                "widgets_values": ["secret_private_prompt", "bad_hands"]
            }
        ],
        "links": []
    });
    fs::write(
        wf_dir.join("sample_wf.json"),
        serde_json::to_string(&sample_wf).unwrap(),
    )
    .unwrap();

    let agent = srv
        .mint_agent(
            "wf-agent",
            vec![AgentCapability::MetaRead, AgentCapability::RunSubmit],
        )
        .await;

    // HTTP /api/workflows/{name}/schema must sanitize private image/prompt fields for Agent.
    let owner_schema = srv
        .get_ok("/api/workflows/sample_wf/schema", OWNER_TOKEN)
        .await;
    let agent_schema = srv
        .get_ok("/api/workflows/sample_wf/schema", &agent.token)
        .await;
    assert!(
        owner_schema.to_string().contains("secret_ref_photo.png"),
        "expected owner schema to retain workflow image default"
    );
    assert!(
        !agent_schema.to_string().contains("secret_ref_photo.png"),
        "agent workflow schema leaked unsanitized LoadImage filename: {agent_schema}"
    );

    // Agent attempting non-local generation target via HTTP must be rejected with 403.
    let cid = Uuid::new_v4().to_string();
    let _: Value = srv
        .post_json(
            "/api/studio/collections",
            OWNER_TOKEN,
            &make_collection(cid.clone(), "Gen Col"),
        )
        .await;
    srv.grant(
        &agent.summary.id,
        ResourceKind::Collection,
        &cid,
        AccessLevel::Run,
        MediaPolicy::MetadataOnly,
    )
    .await;

    let remote_submit = srv
        .req(
            Method::POST,
            "/api/studio/generation/submit",
            &agent.token,
            Some(json!({
                "workflowName": "sample_wf.json",
                "collectionId": cid,
                "positive": "1girl",
                "negative": "",
                "instanceUrl": "https://remote-colab.example.com"
            })),
        )
        .await;
    assert_eq!(remote_submit.status(), 403);

    // MetaRead-only agent cannot override ?instance= to scan arbitrary loopback ports or smuggle paths.
    let meta_agent = srv
        .mint_agent("meta-only", vec![AgentCapability::MetaRead])
        .await;
    for bad_path in [
        "/api/studio/media/models?kind=lora&instance=http%3A%2F%2F127.0.0.1%3A9999",
        "/api/studio/media/models?kind=lora&instance=http%3A%2F%2F127.0.0.1%3A8188%2Fsecret%23",
        "/api/workflows/sample_wf/schema?instance=http%3A%2F%2F127.0.0.1%3A9999",
    ] {
        let resp = srv
            .req(Method::GET, bad_path, &meta_agent.token, None)
            .await;
        assert_eq!(
            resp.status(),
            403,
            "expected 403 for MetaRead agent overriding instance on {bad_path}"
        );
    }
    let default_schema = srv
        .get_ok("/api/workflows/sample_wf/schema", &meta_agent.token)
        .await;
    assert!(default_schema.is_object());
}

#[tokio::test]
async fn intelligence_routes_are_owner_only_mask_secrets_and_fallback_offline() {
    let srv = spawn_server().await;
    let agent = srv
        .mint_agent("intel-agent", vec![AgentCapability::MetaRead])
        .await;

    let agent_llm = srv
        .req(
            Method::GET,
            "/api/studio/intelligence/llm-settings",
            &agent.token,
            None,
        )
        .await;
    assert_eq!(agent_llm.status(), 403);

    let secret_key = "sk-super-secret-live-key-9876";
    let saved_llm = srv
        .ok(
            Method::PUT,
            "/api/studio/intelligence/llm-settings",
            OWNER_TOKEN,
            Some(json!({
                "enabled": true,
                "baseUrl": "https://api.example.com/v1",
                "model": "gpt-4o-mini",
                "apiKey": secret_key,
            })),
        )
        .await;
    assert_eq!(saved_llm["hasApiKey"], true);
    assert_eq!(saved_llm["apiKeyPreview"], "sk-***9876");
    assert!(!saved_llm.to_string().contains(secret_key));

    let fetched_llm = srv
        .get_ok("/api/studio/intelligence/llm-settings", OWNER_TOKEN)
        .await;
    assert_eq!(fetched_llm["apiKeyPreview"], "sk-***9876");
    assert!(!fetched_llm.to_string().contains(secret_key));

    // Verify unified single source of truth with /api/settings
    let settings_map = srv.get_ok("/api/settings", OWNER_TOKEN).await;
    assert_eq!(settings_map["llmEnabled"], "true");
    assert_eq!(settings_map["llmBaseUrl"], "https://api.example.com/v1");
    assert_eq!(settings_map["llmModel"], "gpt-4o-mini");

    let updated_via_settings = srv
        .ok(
            Method::PUT,
            "/api/settings",
            OWNER_TOKEN,
            Some(json!({ "llmModel": "gpt-4.1-mini", "llmEnabled": "false" })),
        )
        .await;
    assert_eq!(updated_via_settings["llmModel"], "gpt-4.1-mini");

    let synced_llm = srv
        .get_ok("/api/studio/intelligence/llm-settings", OWNER_TOKEN)
        .await;
    assert_eq!(synced_llm["enabled"], false);
    assert_eq!(synced_llm["model"], "gpt-4.1-mini");

    // Verify non-JSON extractor rejections are sanitized without leaking serde internals
    let malformed = srv
        .req(
            Method::POST,
            "/api/studio/intelligence/scene-to-tags",
            OWNER_TOKEN,
            Some(json!({ "unexpectedField": 123 })),
        )
        .await;
    assert!(malformed.status().is_client_error());
    let err_body: serde_json::Value = malformed.json().await.unwrap();
    let msg = err_body["message"].as_str().unwrap_or("");
    assert!(!msg.contains("SceneToTagsPayload"));
    assert!(!msg.contains("missing field"));

    let tags = srv
        .post_ok(
            "/api/studio/intelligence/scene-to-tags",
            OWNER_TOKEN,
            json!({
                "description": "1girl, sunset, 不要 blurry",
                "includeSensitive": false,
                "useLlm": false,
            }),
        )
        .await;
    assert_eq!(tags["engine"], "offline");
    assert!(tags["groups"].is_array());
    assert_eq!(tags["negative"].as_array().unwrap().len(), 1);
}
