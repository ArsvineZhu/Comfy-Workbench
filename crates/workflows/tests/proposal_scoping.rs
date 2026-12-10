#![allow(clippy::unwrap_used, clippy::expect_used)]

use chrono::Utc;
use uuid::Uuid;
use workbench_auth::{AuthService, CreateGrantRequest, CreateProposalRequest};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalPatch, AgentProposalStatus, MediaPolicy, Principal,
    ResourceKind,
};
use workbench_platform::events::EventBus;
use workbench_platform::store::StudioStore;
use workbench_workflows::{
    CollectionShared, ModelBinding, PromptCollection, PromptScene, SceneOverride, TagSection,
    TagToken, WardrobeMode, WorkflowDocumentStore, WorkflowError,
};

fn make_scene(id: &str, title: &str, token_raw: &str) -> PromptScene {
    PromptScene {
        id: id.to_owned(),
        title: title.to_owned(),
        note: None,
        folder_id: None,
        labels: None,
        sections: vec![TagSection {
            id: Uuid::new_v4().to_string(),
            title: "Main".to_owned(),
            enabled: true,
            tokens: vec![TagToken {
                id: Uuid::new_v4().to_string(),
                raw: token_raw.to_owned(),
                enabled: true,
                redacted: None,
                origin: None,
            }],
        }],
        r#override: SceneOverride {
            wardrobe_mode: WardrobeMode::Inherit,
            wardrobe_tokens: Vec::new(),
            suppressed_token_ids: Vec::new(),
        },
        negative: Vec::new(),
        workflow: None,
        updated_at: Utc::now().to_rfc3339(),
    }
}

fn add_token_patch(scene_id: Option<String>, token: &str) -> AgentProposalPatch {
    AgentProposalPatch::PatchScene {
        scene_id,
        title: None,
        collection_title: None,
        section_title: None,
        sections: None,
        positive: None,
        add_tokens: Some(vec![token.to_owned()]),
        remove_tokens: None,
        negative: None,
        add_negative: None,
    }
}

fn make_two_scene_collection(col_id: &str, scene_a: &str, scene_b: &str) -> PromptCollection {
    PromptCollection {
        kind: "prompt-ide.collection".to_owned(),
        schema_version: 2,
        id: col_id.to_owned(),
        title: "Two Scene Collection".to_owned(),
        base_preset_id: None,
        workflow_name: Some("mock.json".to_owned()),
        model_binding: ModelBinding {
            checkpoint: None,
            character_lora: None,
            style_lora: None,
        },
        workflow_params: None,
        shared: CollectionShared {
            triggers: Vec::new(),
            style: Vec::new(),
            character: Vec::new(),
            wardrobe: Vec::new(),
            negative: Vec::new(),
        },
        active_scene_id: Some(scene_a.to_owned()),
        scene_folders: None,
        scenes: vec![
            make_scene(scene_a, "Scene A", "alpha"),
            make_scene(scene_b, "Scene B", "beta"),
        ],
        lint_enabled: true,
        default_scene_sections: vec!["Main".to_owned()],
    }
}

#[test]
fn scene_proposal_rejects_cross_scene_override_and_missing_explicit_scene() {
    let db = StudioStore::open_in_memory().unwrap();
    let auth = AuthService::new(db.clone(), EventBus::new(16));
    let doc_store = WorkflowDocumentStore::new(db, auth.clone());

    let col_id = Uuid::new_v4().to_string();
    let scene_a = Uuid::new_v4().to_string();
    let scene_b = Uuid::new_v4().to_string();
    let collection = make_two_scene_collection(&col_id, &scene_a, &scene_b);
    doc_store
        .put_collection(&Principal::Owner, &collection, None, true)
        .unwrap();

    let minted = auth
        .mint_token("scene-proposer", vec![AgentCapability::ScenePropose], None)
        .unwrap();
    for (kind, id) in [
        (ResourceKind::Scene, scene_a.clone()),
        (ResourceKind::Collection, col_id.clone()),
    ] {
        auth.grant_resource(CreateGrantRequest {
            token_id: minted.summary.id.clone(),
            resource_kind: kind,
            resource_id: id,
            access_level: AccessLevel::Propose,
            media_policy: MediaPolicy::MetadataOnly,
            expires_at: None,
        })
        .unwrap();
    }
    let agent = Principal::Agent {
        token_id: minted.summary.id,
        capabilities: minted.summary.capabilities,
        expires_at: None,
    };

    // 1. Scene-scoped proposal for scene_a attempting to override patch.scene_id to scene_b must fail.
    let hijack = auth
        .create_proposal(
            &agent,
            CreateProposalRequest {
                resource_kind: ResourceKind::Scene,
                resource_id: scene_a.clone(),
                summary: "Cross-scene override".to_owned(),
                patch: add_token_patch(Some(scene_b.clone()), "injected"),
            },
        )
        .unwrap();
    assert!(matches!(
        doc_store.apply_scene_proposal(&Principal::Owner, &hijack.id),
        Err(WorkflowError::Validation(_))
    ));
    assert!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))
            .unwrap()
            .iter()
            .any(|p| p.id == hijack.id)
    );

    // 2. Explicit missing scene_id on a collection proposal must return NotFound (no silent fallback).
    let missing_scene = Uuid::new_v4().to_string();
    let missing_prop = auth
        .create_proposal(
            &agent,
            CreateProposalRequest {
                resource_kind: ResourceKind::Collection,
                resource_id: col_id.clone(),
                summary: "Missing explicit scene".to_owned(),
                patch: add_token_patch(Some(missing_scene), "ghost_token"),
            },
        )
        .unwrap();
    assert!(matches!(
        doc_store.apply_scene_proposal(&Principal::Owner, &missing_prop.id),
        Err(WorkflowError::NotFound(_))
    ));
    assert!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))
            .unwrap()
            .iter()
            .any(|p| p.id == missing_prop.id)
    );

    // Verify neither scene was mutated by either rejected proposal.
    let reloaded = doc_store
        .get_collection(&Principal::Owner, &col_id)
        .unwrap();
    for scene in &reloaded.collection.scenes {
        assert!(
            scene.sections[0]
                .tokens
                .iter()
                .all(|t| t.raw != "injected" && t.raw != "ghost_token")
        );
    }
}
