use chrono::Utc;
use uuid::Uuid;
use workbench_auth::{AuthError, AuthService};
use workbench_contracts::{AgentCapability, Principal, ResourceKind};
use workbench_platform::events::EventBus;
use workbench_platform::store::{StudioStore, params};
use workbench_workflows::{
    CollectionShared, ImportCollisionStrategy, ModelBinding, ModelSlot, PromptBasePreset,
    PromptCollection, PromptScene, SceneFolder, SceneOverride, TagSection, TagToken, WardrobeMode,
    WorkflowDocumentStore, WorkflowError, compile_collection_scene, validate_collection,
};

fn token(id: &str, raw: &str, redacted: bool) -> TagToken {
    TagToken {
        id: id.to_owned(),
        raw: raw.to_owned(),
        enabled: true,
        redacted: if redacted { Some(true) } else { None },
        origin: None,
    }
}

fn sample_preset(id: &str) -> PromptBasePreset {
    PromptBasePreset {
        kind: "prompt-ide.preset".to_owned(),
        schema_version: 2,
        id: id.to_owned(),
        title: "Anime Master".to_owned(),
        description: "Baseline quality tokens".to_owned(),
        style_tokens: vec![
            token("p1", "masterpiece", false),
            token("p2", "best quality", false),
            token("p3", "secret_preset_tag", true),
        ],
        negative_tokens: vec![token("pn1", "lowres", false)],
        style_lora: Some(ModelSlot {
            name: "style_v1.safetensors".to_owned(),
            strength: 0.6,
        }),
    }
}

fn sample_collection(
    col_id: &str,
    preset_id: &str,
    scene_id: &str,
    folder_id: &str,
    wardrobe_mode: WardrobeMode,
) -> PromptCollection {
    PromptCollection {
        kind: "prompt-ide.collection".to_owned(),
        schema_version: 2,
        id: col_id.to_owned(),
        title: "Heroine Pack".to_owned(),
        base_preset_id: Some(preset_id.to_owned()),
        workflow_name: Some("CunnyLite-EX-V1.json".to_owned()),
        model_binding: ModelBinding {
            checkpoint: Some("base.safetensors".to_owned()),
            character_lora: Some(ModelSlot {
                name: "char_alice.safetensors".to_owned(),
                strength: 0.85,
            }),
            style_lora: None,
        },
        workflow_params: None,
        shared: CollectionShared {
            triggers: vec![token("s1", "alice_trigger", false)],
            style: vec![token("s2", "(masterpiece:1.2)", false)],
            character: vec![
                token("s3", "blue eyes", false),
                token("s4", "private_kink_tag", true),
            ],
            wardrobe: vec![token("w1", "school uniform", false)],
            negative: vec![token("sn1", "bad hands", false)],
        },
        active_scene_id: Some(scene_id.to_owned()),
        scene_folders: Some(vec![SceneFolder {
            id: folder_id.to_owned(),
            title: "Outdoors".to_owned(),
        }]),
        scenes: vec![PromptScene {
            id: scene_id.to_owned(),
            title: "Sunset Roof".to_owned(),
            note: None,
            folder_id: Some(folder_id.to_owned()),
            labels: Some(vec!["sunset".to_owned()]),
            sections: vec![TagSection {
                id: "sec-1".to_owned(),
                title: "Action".to_owned(),
                enabled: true,
                tokens: vec![
                    token("t1", "BREAK", false),
                    token("t2", "standing on rooftop", false),
                    token("t3", "redacted_scene_tag", true),
                ],
            }],
            r#override: SceneOverride {
                wardrobe_mode,
                wardrobe_tokens: vec![token("sw1", "summer dress", false)],
                suppressed_token_ids: vec!["p2".to_owned()],
            },
            negative: vec![token("scn1", "blurry", false)],
            workflow: None,
            updated_at: Utc::now().to_rfc3339(),
        }],
        lint_enabled: true,
        default_scene_sections: vec!["Action".to_owned()],
    }
}

#[test]
fn three_layer_compilation_wardrobe_modes_and_agent_redaction() {
    let col_id = Uuid::new_v4().to_string();
    let preset_id = Uuid::new_v4().to_string();
    let scene_id = Uuid::new_v4().to_string();
    let folder_id = Uuid::new_v4().to_string();
    let preset = sample_preset(&preset_id);

    // Replace wardrobe mode omits shared.wardrobe and uses scene.override.wardrobeTokens
    let col_replace = sample_collection(
        &col_id,
        &preset_id,
        &scene_id,
        &folder_id,
        WardrobeMode::Replace,
    );
    let owner_compiled =
        compile_collection_scene(&col_replace, Some(&preset), None, &Principal::Owner);
    assert_eq!(owner_compiled.suppressed_count, 1);
    assert!(!owner_compiled.positive.contains("best quality"));
    assert!(!owner_compiled.positive.contains("school uniform"));
    assert!(owner_compiled.positive.contains("summer dress"));
    assert!(owner_compiled.positive.contains("private_kink_tag"));
    assert!(
        owner_compiled
            .positive
            .contains("BREAK standing on rooftop")
    );
    assert!(owner_compiled.display_positive.contains("•••"));
    assert!(!owner_compiled.display_positive.contains("private_kink_tag"));

    // Patch wardrobe mode keeps BOTH shared.wardrobe and scene.override.wardrobeTokens
    let col_patch = sample_collection(
        &col_id,
        &preset_id,
        &scene_id,
        &folder_id,
        WardrobeMode::Patch,
    );
    let patch_compiled =
        compile_collection_scene(&col_patch, Some(&preset), None, &Principal::Owner);
    assert!(patch_compiled.positive.contains("school uniform"));
    assert!(patch_compiled.positive.contains("summer dress"));

    // Agent principal strips all redacted tokens completely
    let agent = Principal::Agent {
        token_id: "tok-1".to_owned(),
        capabilities: vec![AgentCapability::SceneRead],
        expires_at: None,
    };
    let agent_compiled = compile_collection_scene(&col_replace, Some(&preset), None, &agent);
    assert!(!agent_compiled.positive.contains("secret_preset_tag"));
    assert!(!agent_compiled.positive.contains("private_kink_tag"));
    assert!(!agent_compiled.positive.contains("redacted_scene_tag"));
    assert!(!agent_compiled.display_positive.contains("•••"));
    assert!(
        agent_compiled
            .positive_tokens
            .iter()
            .all(|e| !e.token.is_redacted())
    );
}

#[test]
fn collection_validation_rejects_unknown_folder_id() {
    let col_id = Uuid::new_v4().to_string();
    let preset_id = Uuid::new_v4().to_string();
    let scene_id = Uuid::new_v4().to_string();
    let folder_id = Uuid::new_v4().to_string();
    let mut col = sample_collection(
        &col_id,
        &preset_id,
        &scene_id,
        &folder_id,
        WardrobeMode::Inherit,
    );
    col.scenes[0].folder_id = Some(Uuid::new_v4().to_string());
    let err = validate_collection(&col);
    assert!(matches!(err, Err(WorkflowError::Validation(_))));
}

#[test]
fn sqlite_store_enforces_grants_indexed_columns_revisions_and_bundles()
-> Result<(), Box<dyn std::error::Error>> {
    let db = StudioStore::open_in_memory()?;
    let auth = AuthService::new(db.clone(), EventBus::new(16));
    let doc_store = WorkflowDocumentStore::new(db.clone(), auth);
    let col_id = Uuid::new_v4().to_string();
    let preset_id = Uuid::new_v4().to_string();
    let scene_id = Uuid::new_v4().to_string();
    let folder_id = Uuid::new_v4().to_string();
    let preset = sample_preset(&preset_id);
    let col = sample_collection(
        &col_id,
        &preset_id,
        &scene_id,
        &folder_id,
        WardrobeMode::Patch,
    );

    let saved_preset = doc_store.put_preset(&Principal::Owner, &preset, None, true)?;
    let saved_col = doc_store.put_collection(&Principal::Owner, &col, None, true)?;

    // Verify indexed summary columns directly in SQLite
    db.with_read(|conn| -> Result<(), WorkflowError> {
        let (wf_name, scene_count, char_lora): (Option<String>, i64, Option<String>) = conn
            .query_row(
                "SELECT workflow_name, scene_count, character_lora FROM studio_collections WHERE id = ?1",
                params![col_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(workbench_platform::store::StoreError::from)?;
        assert_eq!(wf_name.as_deref(), Some("CunnyLite-EX-V1.json"));
        assert_eq!(scene_count, 1);
        assert_eq!(char_lora.as_deref(), Some("char_alice.safetensors"));
        Ok(())
    })?;

    // Optimistic revision conflict check
    let stale_err = doc_store.put_collection(&Principal::Owner, &col, Some("wrong-rev"), false);
    assert!(matches!(stale_err, Err(WorkflowError::Conflict(_))));
    let updated_col =
        doc_store.put_collection(&Principal::Owner, &col, Some(&saved_col.revision), false)?;
    assert_ne!(updated_col.revision, saved_col.revision);

    // Default-deny Agent isolation (must be a registered active token)
    let now_iso = Utc::now().to_rfc3339();
    db.with_write(|tx| -> Result<(), WorkflowError> {
        tx.execute(
            "INSERT INTO agent_tokens (id, name, token_hash, capabilities_json, created_at) \
             VALUES (?1, 'Test Agent', 'hash-1', '[\"sceneRead\"]', ?2)",
            params!["agent-tok-1", now_iso],
        )
        .map_err(workbench_platform::store::StoreError::from)?;
        Ok(())
    })?;
    let agent = Principal::Agent {
        token_id: "agent-tok-1".to_owned(),
        capabilities: vec![AgentCapability::SceneRead],
        expires_at: None,
    };
    assert!(doc_store.list_collections(&agent)?.is_empty());
    let deny_err = doc_store.get_collection(&agent, &col_id);
    assert!(matches!(
        deny_err,
        Err(WorkflowError::Auth(AuthError::GrantRequired(ref d))) if d.resource_kind == ResourceKind::Collection && d.resource_id == col_id
    ));

    // Issue read grant for the agent
    db.with_write(|tx| -> Result<(), WorkflowError> {
        tx.execute(
            "INSERT INTO agent_grants (id, token_id, resource_kind, resource_id, access_level, media_policy, created_at) \
             VALUES ('grant-1', 'agent-tok-1', 'collection', ?1, 'read', 'metadataOnly', ?2)",
            params![col_id, now_iso],
        )
        .map_err(workbench_platform::store::StoreError::from)?;
        Ok(())
    })?;

    // Granted agent can list & read with redacted tokens stripped
    assert_eq!(doc_store.list_collections(&agent)?.len(), 1);
    let agent_view = doc_store.get_collection(&agent, &col_id)?;
    assert!(
        agent_view
            .collection
            .shared
            .character
            .iter()
            .all(|t| !t.is_redacted())
    );
    assert!(
        agent_view.collection.scenes[0].sections[0]
            .tokens
            .iter()
            .all(|t| !t.is_redacted())
    );

    // Export and import bundle with Skip & Copy collision strategies
    let bundle = doc_store.export_bundle(
        &Principal::Owner,
        std::slice::from_ref(&saved_preset.preset.id),
        std::slice::from_ref(&col_id),
    )?;
    let skip_res =
        doc_store.import_bundle(&Principal::Owner, &bundle, ImportCollisionStrategy::Skip)?;
    assert_eq!(skip_res.skipped.len(), 2);
    let copy_res =
        doc_store.import_bundle(&Principal::Owner, &bundle, ImportCollisionStrategy::Copy)?;
    assert_eq!(copy_res.imported.len(), 2);
    assert_eq!(doc_store.list_collections(&Principal::Owner)?.len(), 2);
    Ok(())
}

#[test]
fn revoked_token_and_scene_propose_capability_parity() -> Result<(), Box<dyn std::error::Error>> {
    use workbench_auth::CreateGrantRequest;
    use workbench_contracts::{AccessLevel, MediaPolicy};

    let db = StudioStore::open_in_memory()?;
    let auth = AuthService::new(db.clone(), EventBus::new(16));
    let doc_store = WorkflowDocumentStore::new(db, auth.clone());

    let col_id = Uuid::new_v4().to_string();
    let preset_id = Uuid::new_v4().to_string();
    let scene_id = Uuid::new_v4().to_string();
    let folder_id = Uuid::new_v4().to_string();
    doc_store.put_preset(&Principal::Owner, &sample_preset(&preset_id), None, true)?;
    doc_store.put_collection(
        &Principal::Owner,
        &sample_collection(
            &col_id,
            &preset_id,
            &scene_id,
            &folder_id,
            WardrobeMode::Inherit,
        ),
        None,
        true,
    )?;

    let minted = auth.mint_token("proposer", vec![AgentCapability::ScenePropose], None)?;
    auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id.clone(),
        resource_kind: ResourceKind::Collection,
        resource_id: col_id.clone(),
        access_level: AccessLevel::Propose,
        media_policy: MediaPolicy::MetadataOnly,
        expires_at: None,
    })?;
    let agent = Principal::Agent {
        token_id: minted.summary.id.clone(),
        capabilities: minted.summary.capabilities,
        expires_at: None,
    };
    assert_eq!(doc_store.list_collections(&agent)?.len(), 1);
    assert_eq!(doc_store.list_presets(&agent)?.len(), 1);

    assert!(auth.revoke_token(&minted.summary.id)?);
    assert!(matches!(
        doc_store.list_collections(&agent),
        Err(WorkflowError::Auth(AuthError::RevokedToken))
    ));
    assert!(matches!(
        doc_store.get_collection(&agent, &col_id),
        Err(WorkflowError::Auth(AuthError::RevokedToken))
    ));
    assert!(matches!(
        doc_store.list_presets(&agent),
        Err(WorkflowError::Auth(AuthError::RevokedToken))
    ));
    Ok(())
}

fn add_token_patch(
    scene_id: Option<String>,
    section_title: Option<&str>,
    token: &str,
) -> workbench_contracts::AgentProposalPatch {
    workbench_contracts::AgentProposalPatch::PatchScene {
        scene_id,
        title: None,
        collection_title: None,
        section_title: section_title.map(ToOwned::to_owned),
        sections: None,
        positive: None,
        add_tokens: Some(vec![token.to_owned()]),
        remove_tokens: None,
        negative: None,
        add_negative: None,
    }
}

#[test]
fn atomic_scene_proposal_commits_or_rolls_back() -> Result<(), Box<dyn std::error::Error>> {
    use workbench_auth::{CreateGrantRequest, CreateProposalRequest};
    use workbench_contracts::{AccessLevel, AgentProposalStatus, MediaPolicy};

    let db = StudioStore::open_in_memory()?;
    let auth = AuthService::new(db.clone(), EventBus::new(16));
    let doc_store = WorkflowDocumentStore::new(db, auth.clone());

    let (col_id, preset_id, scene_id, folder_id) = (
        Uuid::new_v4().to_string(),
        Uuid::new_v4().to_string(),
        Uuid::new_v4().to_string(),
        Uuid::new_v4().to_string(),
    );
    doc_store.put_preset(&Principal::Owner, &sample_preset(&preset_id), None, true)?;
    doc_store.put_collection(
        &Principal::Owner,
        &sample_collection(
            &col_id,
            &preset_id,
            &scene_id,
            &folder_id,
            WardrobeMode::Inherit,
        ),
        None,
        true,
    )?;

    let minted = auth.mint_token("proposer", vec![AgentCapability::ScenePropose], None)?;
    let missing_scene_id = Uuid::new_v4().to_string();
    for (kind, id) in [
        (ResourceKind::Collection, col_id.clone()),
        (ResourceKind::Scene, missing_scene_id.clone()),
    ] {
        auth.grant_resource(CreateGrantRequest {
            token_id: minted.summary.id.clone(),
            resource_kind: kind,
            resource_id: id,
            access_level: AccessLevel::Propose,
            media_policy: MediaPolicy::MetadataOnly,
            expires_at: None,
        })?;
    }
    let agent = Principal::Agent {
        token_id: minted.summary.id,
        capabilities: minted.summary.capabilities,
        expires_at: None,
    };

    let bad_prop = auth.create_proposal(
        &agent,
        CreateProposalRequest {
            resource_kind: ResourceKind::Scene,
            resource_id: missing_scene_id,
            summary: "Bad target scene".to_owned(),
            patch: add_token_patch(None, None, "golden_hour"),
        },
    )?;
    assert!(matches!(
        doc_store.apply_scene_proposal(&Principal::Owner, &bad_prop.id),
        Err(WorkflowError::NotFound(_))
    ));
    assert!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))?
            .iter()
            .any(|p| p.id == bad_prop.id)
    );

    let good_prop = auth.create_proposal(
        &agent,
        CreateProposalRequest {
            resource_kind: ResourceKind::Collection,
            resource_id: col_id,
            summary: "Add golden_hour".to_owned(),
            patch: add_token_patch(Some(scene_id), Some("Action"), "golden_hour"),
        },
    )?;
    let (resolved, updated) = doc_store.apply_scene_proposal(&Principal::Owner, &good_prop.id)?;
    assert_eq!(resolved.status, AgentProposalStatus::Applied);
    assert!(
        updated.collection.scenes[0].sections[0]
            .tokens
            .iter()
            .any(|t| t.raw == "golden_hour")
    );
    Ok(())
}
