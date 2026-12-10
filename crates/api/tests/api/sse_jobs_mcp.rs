use std::collections::BTreeMap;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;
use workbench_contracts::{
    AgentCapability, CustomTagsResponse, DictionaryLintRequest, DictionaryLookupRequest,
    DomainEvent, JobApprovePayload, JobKind, JobPayload, JobSnapshot, JobStatus, ResourceKind,
    ResourceRef, RevokeAllTokensResponse, Sensitivity, SettingsMap, WhitelistTagRequest,
    WhitelistTagResponse,
};
use workbench_platform::jobs::EnqueueJobRequest;

use crate::common::{OWNER_TOKEN, spawn_server};

#[tokio::test]
async fn sse_events_filter_by_principal_replay_and_close_on_shutdown() {
    let srv = spawn_server().await;
    let agent = srv
        .mint_agent("sse-agent", vec![AgentCapability::MetaRead])
        .await;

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
    let public_ev = srv.services.events.publish(
        None,
        Sensitivity::Public,
        DomainEvent::SettingsChanged {
            keys: vec!["locale".to_owned()],
            updated_at: chrono::Utc::now(),
        },
    );

    let resp = srv
        .client
        .get(format!("{}/api/events", srv.base_url))
        .header("authorization", format!("Bearer {}", agent.token))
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

    // Verify incremental replay from Last-Event-ID picks up subsequent burst events
    // and terminates promptly when shutdown_token fires.
    let after_ev = srv.services.events.publish(
        None,
        Sensitivity::Public,
        DomainEvent::SettingsChanged {
            keys: vec!["theme".to_owned()],
            updated_at: chrono::Utc::now(),
        },
    );
    assert!(after_ev.id > public_ev.id);

    let resp2 = srv
        .client
        .get(format!("{}/api/events", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .header("last-event-id", public_ev.id.to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(resp2.status(), 200);
    let mut stream2 = resp2.bytes_stream();
    let chunk2 = tokio::time::timeout(Duration::from_secs(2), stream2.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&chunk2).contains("theme"));

    srv.services.shutdown_token.cancel();
    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        while stream2.next().await.is_some() {}
    })
    .await;
    assert!(
        closed.is_ok(),
        "SSE stream should close immediately on shutdown_token.cancel()"
    );
}

#[tokio::test]
async fn dictionary_settings_custom_tags_and_revoke_all_work() {
    let srv = spawn_server().await;
    let agent = srv
        .mint_agent("dict-agent", vec![AgentCapability::MetaRead])
        .await;

    let mut patch = BTreeMap::new();
    patch.insert("locale".to_owned(), "en-US".to_owned());
    let updated: SettingsMap = srv
        .client
        .put(format!("{}/api/settings", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .json(&SettingsMap::from(patch))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated.get("locale").map(String::as_str), Some("en-US"));

    let wl: WhitelistTagResponse = srv
        .post_json(
            "/api/dictionary/whitelist",
            OWNER_TOKEN,
            &WhitelistTagRequest {
                tag: "starlight_ribbon".to_owned(),
                category: Some("general".to_owned()),
                translation: Some("星光丝带".to_owned()),
            },
        )
        .await;
    assert!(wl.ok && wl.tag == "starlight_ribbon" && wl.entry_count >= 1);

    let owner_custom: CustomTagsResponse = srv
        .get_json("/api/dictionary/custom-tags", OWNER_TOKEN)
        .await;
    assert!(owner_custom.directory.is_some());
    assert!(owner_custom.entries.iter().any(|e| {
        e.canonical == "starlight_ribbon" && e.translation.as_deref() == Some("星光丝带")
    }));

    let agent_custom: CustomTagsResponse = srv
        .get_json("/api/dictionary/custom-tags", &agent.token)
        .await;
    assert!(agent_custom.directory.is_none());

    let search = srv
        .get_ok("/api/dictionary/search?q=starlight", OWNER_TOKEN)
        .await;
    assert_eq!(search["total"], 1);

    let lookup: Value = srv
        .post_json(
            "/api/dictionary/lookup",
            OWNER_TOKEN,
            &DictionaryLookupRequest {
                tags: vec!["starlight_ribbon".to_owned()],
            },
        )
        .await;
    assert_eq!(lookup["items"][0]["found"], true);

    let lint = srv
        .req(
            Method::POST,
            "/api/dictionary/lint",
            OWNER_TOKEN,
            Some(
                serde_json::to_value(DictionaryLintRequest {
                    prompt: "starlight_ribbon, starlight_ribbon".to_owned(),
                    negative: None,
                })
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(lint.status(), 200);

    let revoke_raw: Value = srv
        .post_empty("/api/auth/tokens/revoke-all", OWNER_TOKEN)
        .await;
    assert!(revoke_raw.get("revokedCount").is_none());
    let revoke_typed: RevokeAllTokensResponse = serde_json::from_value(revoke_raw).unwrap();
    assert_eq!(revoke_typed.revoked, 1);
}

#[tokio::test]
async fn jobs_access_approval_rejection_and_mcp_auth_middleware() {
    let srv = spawn_server().await;
    let bare_agent = srv.mint_agent("no-meta-agent", vec![]).await;
    let meta_agent = srv
        .mint_agent("meta-agent", vec![AgentCapability::MetaRead])
        .await;

    // Jobs endpoints enforce MetaRead consistently with MCP.
    assert_eq!(
        srv.req(Method::GET, "/api/jobs", &bare_agent.token, None)
            .await
            .status(),
        403
    );

    let bound_job = srv
        .services
        .jobs
        .enqueue(EnqueueJobRequest {
            kind: JobKind::ModelDownload,
            label: "resource-bound job".to_owned(),
            origin_principal_id: "owner".to_owned(),
            resource_ref: Some(ResourceRef {
                kind: ResourceKind::LoraProject,
                id: "secret-proj".to_owned(),
            }),
            payload: JobPayload::ModelDownload {
                model_id: "demo-model".to_owned(),
                override_url: None,
                use_loopback_client: false,
            },
            requires_approval: true,
        })
        .unwrap();

    // Ungranted Agent cannot inspect resource-bound job directly.
    let ungranted = srv
        .req(
            Method::GET,
            &format!("/api/jobs/{}", bound_job.id),
            &meta_agent.token,
            None,
        )
        .await;
    assert_eq!(ungranted.status(), 403);

    let approved: JobSnapshot = srv
        .post_json(
            &format!("/api/jobs/{}/approve", bound_job.id),
            OWNER_TOKEN,
            &JobApprovePayload {
                approved: true,
                reason: None,
            },
        )
        .await;
    assert_eq!(approved.status, JobStatus::Queued);

    let pending_reject = srv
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
            &format!("/api/jobs/{}/approve", pending_reject.id),
            OWNER_TOKEN,
            &JobApprovePayload {
                approved: false,
                reason: Some("GPU quota low".to_owned()),
            },
        )
        .await;
    assert_eq!(rejected.status, JobStatus::Cancelled);
    assert_eq!(rejected.error.as_deref(), Some("GPU quota low"));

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
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&json!({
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
