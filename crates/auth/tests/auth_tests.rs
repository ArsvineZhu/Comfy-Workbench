#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use workbench_auth::{
    AuditRecordInput, AuthError, AuthGrantChecker, AuthService, CreateGrantRequest,
    CreateProposalRequest, MediaUrlSigner, TOKEN_PREFIX,
};
use workbench_contracts::{
    AccessLevel, AgentAuditDecision, AgentCapability, AgentProposalPatch, AgentProposalStatus,
    ApiErrorDetails, DomainEvent, ErrorCode, MediaPolicy, ResourceKind, ResourceRef, Sensitivity,
};
use workbench_platform::events::EventBus;
use workbench_platform::store::{StoreError, StudioStore};

#[test]
fn token_mint_hash_only_verify_and_revoke() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(32);
    let auth = AuthService::new(store.clone(), bus);

    let minted = auth
        .mint_token(
            "Codex helper",
            vec![AgentCapability::MetaRead, AgentCapability::SceneRead],
            None,
        )
        .unwrap();
    assert!(minted.token.starts_with(TOKEN_PREFIX));
    assert_eq!(minted.token.len(), TOKEN_PREFIX.len() + 64);

    // Ensure plaintext token is NOT persisted in SQLite
    let stored_hash: String = store
        .with_read(|conn| {
            conn.query_row(
                "SELECT token_hash FROM agent_tokens WHERE id = ?1",
                [&minted.summary.id],
                |row| row.get(0),
            )
            .map_err(StoreError::from)
        })
        .unwrap();
    assert_ne!(stored_hash, minted.token);
    assert_eq!(stored_hash.len(), 64);

    let principal = auth.verify_token(&minted.token).unwrap();
    assert_eq!(principal.id(), minted.summary.id);
    assert!(matches!(
        auth.verify_token("cw_ag_0000"),
        Err(AuthError::InvalidToken)
    ));

    assert!(auth.revoke_token(&minted.summary.id).unwrap());
    assert!(matches!(
        auth.verify_token(&minted.token),
        Err(AuthError::RevokedToken)
    ));

    // Mint two more and revoke all
    let m2 = auth
        .mint_token("A", vec![AgentCapability::MetaRead], None)
        .unwrap();
    let m3 = auth
        .mint_token("B", vec![AgentCapability::MetaRead], None)
        .unwrap();
    assert_eq!(auth.revoke_all_tokens().unwrap(), 2);
    assert!(matches!(
        auth.verify_token(&m2.token),
        Err(AuthError::RevokedToken)
    ));
    assert!(matches!(
        auth.verify_token(&m3.token),
        Err(AuthError::RevokedToken)
    ));
}

#[test]
fn grants_check_access_and_api_error_mapping() {
    let store = StudioStore::open_in_memory().unwrap();
    let auth = AuthService::new(store, EventBus::new(32));

    let minted = auth
        .mint_token(
            "Studio agent",
            vec![
                AgentCapability::SceneRead,
                AgentCapability::ScenePropose,
                AgentCapability::AssetRead,
            ],
            None,
        )
        .unwrap();
    let agent = auth.verify_token(&minted.token).unwrap();

    // Missing grant -> GrantRequired with structured ApiError
    let err = auth
        .check_access(&agent, ResourceKind::Scene, "scene-1", AccessLevel::Read)
        .unwrap_err();
    let api_err = err.to_api_error();
    assert_eq!(api_err.code, ErrorCode::GrantRequired);
    assert!(matches!(
        api_err.details.as_ref(),
        Some(ApiErrorDetails::GrantRequired(d)) if d.resource_id == "scene-1"
    ));

    // Expired grant is ignored
    auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id.clone(),
        resource_kind: ResourceKind::Scene,
        resource_id: "scene-1".to_owned(),
        access_level: AccessLevel::Read,
        media_policy: MediaPolicy::SafeImagesOnly,
        expires_at: Some(Utc::now() - chrono::Duration::seconds(10)),
    })
    .unwrap();
    assert!(matches!(
        auth.check_access(&agent, ResourceKind::Scene, "scene-1", AccessLevel::Read),
        Err(AuthError::GrantRequired(_))
    ));

    // Active grant allows Read, rejects Propose
    let grant = auth
        .grant_resource(CreateGrantRequest {
            token_id: minted.summary.id.clone(),
            resource_kind: ResourceKind::Scene,
            resource_id: "scene-1".to_owned(),
            access_level: AccessLevel::Read,
            media_policy: MediaPolicy::SafeImagesOnly,
            expires_at: Some(Utc::now() + chrono::Duration::hours(1)),
        })
        .unwrap();
    let scope = auth
        .check_access(&agent, ResourceKind::Scene, "scene-1", AccessLevel::Read)
        .unwrap();
    assert!(scope.can_read_image_bytes(false));
    assert!(!scope.can_read_image_bytes(true));

    assert!(matches!(
        auth.check_access(&agent, ResourceKind::Scene, "scene-1", AccessLevel::Propose),
        Err(AuthError::GrantRequired(_))
    ));

    // Revoking grant denies again
    assert!(auth.revoke_grant(&grant.id).unwrap());
    assert!(matches!(
        auth.check_access(&agent, ResourceKind::Scene, "scene-1", AccessLevel::Read),
        Err(AuthError::GrantRequired(_))
    ));

    // Re-granting the same (token, kind, id) upserts in place instead of appending duplicates
    let first = auth
        .grant_resource(CreateGrantRequest {
            token_id: minted.summary.id.clone(),
            resource_kind: ResourceKind::LoraProject,
            resource_id: "proj-1".to_owned(),
            access_level: AccessLevel::Read,
            media_policy: MediaPolicy::MetadataOnly,
            expires_at: None,
        })
        .unwrap();
    let updated = auth
        .grant_resource(CreateGrantRequest {
            token_id: minted.summary.id.clone(),
            resource_kind: ResourceKind::LoraProject,
            resource_id: "proj-1".to_owned(),
            access_level: AccessLevel::Run,
            media_policy: MediaPolicy::IncludeNsfw,
            expires_at: None,
        })
        .unwrap();
    assert_eq!(first.id, updated.id);
    let listed = auth.list_grants(Some(&minted.summary.id)).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].access_level, AccessLevel::Run);
    assert_eq!(listed[0].media_policy, MediaPolicy::IncludeNsfw);
}

#[tokio::test]
async fn proposals_audit_and_event_bus_filtering() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let auth = AuthService::new(store, bus.clone());

    let minted = auth
        .mint_token(
            "Proposer",
            vec![AgentCapability::ScenePropose, AgentCapability::RunRead],
            None,
        )
        .unwrap();
    let agent = auth.verify_token(&minted.token).unwrap();

    auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id.clone(),
        resource_kind: ResourceKind::Scene,
        resource_id: "scene-42".to_owned(),
        access_level: AccessLevel::Propose,
        media_policy: MediaPolicy::SafeImagesOnly,
        expires_at: None,
    })
    .unwrap();

    let proposal = auth
        .create_proposal(
            &agent,
            CreateProposalRequest {
                resource_kind: ResourceKind::Scene,
                resource_id: "scene-42".to_owned(),
                summary: "Add sunset lighting".to_owned(),
                patch: AgentProposalPatch::PatchScene {
                    scene_id: Some("scene-42".to_owned()),
                    collection_title: None,
                    title: None,
                    section_title: None,
                    sections: None,
                    positive: None,
                    add_tokens: Some(vec!["sunset".to_owned()]),
                    remove_tokens: None,
                    negative: None,
                    add_negative: None,
                },
            },
        )
        .unwrap();
    assert_eq!(proposal.status, AgentProposalStatus::Pending);
    assert_eq!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))
            .unwrap()
            .len(),
        1
    );

    let applied = auth
        .resolve_proposal(&proposal.id, AgentProposalStatus::Applied)
        .unwrap();
    assert_eq!(applied.status, AgentProposalStatus::Applied);
    assert!(applied.resolved_at.is_some());
    assert!(matches!(
        auth.resolve_proposal(&proposal.id, AgentProposalStatus::Discarded),
        Err(AuthError::InvalidState(_))
    ));

    let audit = auth
        .record_audit(AuditRecordInput {
            token_id: minted.summary.id.clone(),
            transport: "mcp".to_owned(),
            action: "scene.propose".to_owned(),
            resource_kind: Some(ResourceKind::Scene),
            resource_id: Some("scene-42".to_owned()),
            decision: AgentAuditDecision::Allow,
        })
        .unwrap();
    assert!(audit.id > 0);
    assert_eq!(auth.list_audit_entries(10).unwrap().len(), 1);

    // EventBus filtering via AuthGrantChecker
    let checker = Arc::new(AuthGrantChecker::new(auth));
    let mut agent_rx = bus.subscribe_for(agent, checker);

    // SensitiveMedia on granted SafeImagesOnly scene -> dropped
    bus.publish(
        Some(ResourceRef {
            kind: ResourceKind::Scene,
            id: "scene-42".to_owned(),
        }),
        Sensitivity::SensitiveMedia,
        DomainEvent::ComfyPreview {
            prompt_id: "p1".to_owned(),
            node_id: None,
            mime_type: "image/jpeg".to_owned(),
            data_url: "data:image/jpeg;base64,AAA".to_owned(),
        },
    );
    // UserContent on granted scene -> delivered
    let expected = bus.publish(
        Some(ResourceRef {
            kind: ResourceKind::Scene,
            id: "scene-42".to_owned(),
        }),
        Sensitivity::UserContent,
        DomainEvent::RunUpdated {
            submission_id: "sub-1".to_owned(),
            state: "succeeded".to_owned(),
            updated_at: Utc::now(),
        },
    );
    let received = agent_rx.recv().await.unwrap();
    assert_eq!(received.id, expected.id);
}

#[test]
fn audit_clear_and_revoked_token_purge() {
    let store = StudioStore::open_in_memory().unwrap();
    let auth = AuthService::new(store, EventBus::new(16));
    let minted = auth
        .mint_token("TempAgent", vec![AgentCapability::MetaRead], None)
        .unwrap();
    auth.record_audit(AuditRecordInput {
        token_id: minted.summary.id.clone(),
        transport: "http".to_owned(),
        action: "GET /api/auth/whoami".to_owned(),
        resource_kind: None,
        resource_id: None,
        decision: AgentAuditDecision::Allow,
    })
    .unwrap();
    assert_eq!(auth.list_audit_entries(10).unwrap().len(), 1);
    assert_eq!(auth.clear_audit_entries().unwrap(), 1);
    assert!(auth.list_audit_entries(10).unwrap().is_empty());

    assert!(auth.revoke_token(&minted.summary.id).unwrap());
    assert_eq!(auth.purge_revoked_tokens().unwrap(), 1);
    assert!(auth.list_tokens().unwrap().is_empty());
}

#[test]
fn hmac_media_url_signer_round_trip_and_expiry() {
    let signer = MediaUrlSigner::new_random().unwrap();
    let sha = "a".repeat(64);
    let url = signer
        .sign_media_path(
            "/api/assets/media",
            &sha,
            MediaPolicy::SafeImagesOnly,
            Duration::from_mins(1),
        )
        .unwrap();
    assert!(url.contains("policy=safeImagesOnly"));
    assert!(url.contains("sig="));
    assert!(!url.contains("token="));

    let exp = 2_000_000_000_i64;
    let sig = signer
        .sign_parts(&sha, MediaPolicy::SafeImagesOnly, exp)
        .unwrap();
    let claims = signer
        .verify_at(exp - 10, &sha, "safeImagesOnly", exp, &sig)
        .unwrap();
    assert_eq!(claims.sha256, sha);
    assert_eq!(claims.media_policy, MediaPolicy::SafeImagesOnly);

    // Tampered policy fails
    assert!(matches!(
        signer.verify_at(exp - 10, &sha, "includeNsfw", exp, &sig),
        Err(AuthError::InvalidSignature)
    ));
    // Expired fails
    assert!(matches!(
        signer.verify_at(exp + 1, &sha, "safeImagesOnly", exp, &sig),
        Err(AuthError::ExpiredSignature)
    ));
}

#[test]
fn corrupt_or_untagged_proposal_patch_returns_invalid_data() {
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(16);
    let auth = AuthService::new(store.clone(), bus);
    let minted = auth
        .mint_token("bad-patch-agent", vec![AgentCapability::ScenePropose], None)
        .unwrap();

    store
        .with_write(|tx| {
            tx.execute(
                "INSERT INTO agent_proposals (id, token_id, resource_kind, resource_id, summary, \
                 patch_json, status, created_at) VALUES \
                 ('prop-bad-1', ?1, 'collection', 'col-1', 'Untagged scene patch', \
                  '{\"addTokens\":[\"golden_hour\"]}', 'pending', '2026-01-01T00:00:00Z')",
                [&minted.summary.id],
            )
            .map_err(StoreError::from)
        })
        .unwrap();

    let err = auth.list_proposals(None).unwrap_err();
    assert!(matches!(err, AuthError::Store(StoreError::InvalidData(_))));
}
