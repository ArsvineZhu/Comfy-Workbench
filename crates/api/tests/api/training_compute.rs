use std::collections::BTreeMap;

use reqwest::Method;
use serde_json::{Value, json};
use workbench_contracts::{
    AccessLevel, AgentCapability, BatchUpsertLoraItemsResponse, CalibrationOverridePayload,
    ColorCalibrationWorkspace, ComputeStatusSummary, JobPayload, JobSnapshot, JobStatus,
    MediaPolicy, ResourceKind,
};
use workbench_platform::store::{StoreError, params};

use crate::common::{OWNER_TOKEN, TestServer, make_jpeg_bytes, make_png_64, spawn_server};

async fn seed_alice_project(srv: &TestServer) -> String {
    let sha = srv
        .services
        .assets
        .import_bytes(&make_png_64())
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
async fn lora_projects_patch_nullable_batch_upsert_plan_calibration_and_delete() {
    let srv = spawn_server().await;
    let sha = seed_alice_project(&srv).await;
    let sha2 = srv
        .services
        .assets
        .import_bytes(&make_jpeg_bytes())
        .unwrap()
        .sha256;

    let base_models = srv.get_ok("/api/lora/base-models", OWNER_TOKEN).await;
    assert!(!base_models.as_array().unwrap().is_empty());

    // Atomic batch upsert adds/updates multiple items in one round-trip.
    let batch_res: BatchUpsertLoraItemsResponse = srv
        .post_json(
            "/api/lora/projects/alice-ui/items/batch",
            OWNER_TOKEN,
            &json!({
                "items": [
                    { "sha256": sha, "groupFolder": "main", "captionOverride": "alice_v1, 1girl" },
                    { "sha256": sha2, "groupFolder": "extra", "captionOverride": "alice_v1, portrait", "excluded": false }
                ]
            }),
        )
        .await;
    assert_eq!(batch_res.updated_count, 2);

    // Patch config including NullablePatch set / keep / null clear on quickTagGroups.
    let set_body = srv
        .ok(
            Method::PATCH,
            "/api/lora/projects/alice-ui",
            OWNER_TOKEN,
            Some(json!({
                "triggerWord": "alice_v2",
                "targetSteps": 1200,
                "extraBlacklist": ["watermark"],
                "quickTagGroups": [{ "name": "Outfit", "tags": ["school uniform"] }]
            })),
        )
        .await;
    assert_eq!(set_body["summary"]["triggerWord"], "alice_v2");
    assert_eq!(set_body["config"]["quickTagGroups"][0]["name"], "Outfit");
    assert!(
        set_body["items"][0]["mediaUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );

    let keep_body = srv
        .ok(
            Method::PATCH,
            "/api/lora/projects/alice-ui",
            OWNER_TOKEN,
            Some(json!({ "targetSteps": 1100 })),
        )
        .await;
    assert_eq!(keep_body["config"]["quickTagGroups"][0]["name"], "Outfit");

    let clear_body = srv
        .ok(
            Method::PATCH,
            "/api/lora/projects/alice-ui",
            OWNER_TOKEN,
            Some(json!({ "quickTagGroups": null })),
        )
        .await;
    assert!(
        clear_body["config"].get("quickTagGroups").is_none()
            || clear_body["config"]["quickTagGroups"].is_null()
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
    assert_eq!(cal["profile"]["name"], "alice-ui-grade");
    let mut overrides = BTreeMap::new();
    overrides.insert(sha.clone(), Some("night_dim".to_owned()));
    let saved: ColorCalibrationWorkspace = srv
        .post_json(
            "/api/lora/projects/alice-ui/calibration/override",
            OWNER_TOKEN,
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
    assert_eq!(saved.profile.override_count, 1);

    let deleted = srv
        .post_ok(
            "/api/lora/projects/alice-ui/delete-items",
            OWNER_TOKEN,
            json!({ "sha256s": [sha, sha2] }),
        )
        .await;
    assert_eq!(deleted["deletedCount"], 2);
    assert_eq!(deleted["remainingCount"], 0);
}

#[tokio::test]
async fn lora_agent_grants_and_approval_gates() {
    let srv = spawn_server().await;
    let _ = seed_alice_project(&srv).await;

    let agent = srv
        .mint_agent(
            "lora-agent",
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

    srv.grant(
        &agent.summary.id,
        ResourceKind::LoraProject,
        "alice-ui",
        AccessLevel::Run,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    assert_eq!(
        srv.req(
            Method::PATCH,
            "/api/lora/projects/alice-ui",
            &agent.token,
            Some(json!({ "targetSteps": 500 })),
        )
        .await
        .status(),
        403
    );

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

    let auto_job: JobSnapshot = srv
        .post_json(
            "/api/lora/projects/alice-ui/colab/auto-train",
            &agent.token,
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

#[tokio::test]
async fn compute_preflight_status_null_state_and_colab_gates() {
    let srv = spawn_server().await;
    let agent = srv
        .mint_agent(
            "ops-agent",
            vec![AgentCapability::ComputeControl, AgentCapability::MetaRead],
        )
        .await;

    let preflight = srv.get_ok("/api/compute/preflight", &agent.token).await;
    assert_eq!(preflight["manifestReady"], true);
    assert_eq!(preflight["sshKey"]["path"], "");
    assert_eq!(preflight["sshClient"]["path"], "");

    let colab_sync = srv
        .post_ok("/api/compute/colab/sync", &agent.token, json!({}))
        .await;
    assert_eq!(colab_sync["status"], JobStatus::AwaitingApproval.as_str());

    assert_eq!(
        srv.req(Method::POST, "/api/compute/local/sync", &agent.token, None)
            .await
            .status(),
        403
    );
    let local_sync_owner = srv
        .ok(Method::POST, "/api/compute/local/sync", OWNER_TOKEN, None)
        .await;
    assert_eq!(local_sync_owner["kind"], "localSync");

    srv.services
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

    let summary: ComputeStatusSummary = srv.get_json("/api/compute/status", OWNER_TOKEN).await;
    assert!(!summary.instances.is_empty());

    let put_summary: ComputeStatusSummary = srv
        .client
        .put(format!("{}/api/compute/active", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .json(&json!({ "url": "" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!put_summary.instances.is_empty());
}
