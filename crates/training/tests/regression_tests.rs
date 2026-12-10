#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::io::Cursor;

use image::{ImageFormat, Rgb, RgbImage};
use tempfile::TempDir;
use workbench_assets::AssetService;
use workbench_auth::{AuthService, CreateGrantRequest, CreateProposalRequest, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalPatch, AgentProposalStatus, LoraPreset, MediaPolicy,
    PredictionType, Principal, ResourceKind,
};
use workbench_platform::events::EventBus;
use workbench_platform::store::{StoreError, StudioStore, runtime_state};
use workbench_training::{
    CreateProjectRequest, LoraProjectConfig, TrainingError, TrainingService, UpsertItemRequest,
};

fn make_png_bytes(r: u8, g: u8, b: u8) -> Vec<u8> {
    let img = RgbImage::from_pixel(32, 32, Rgb([r, g, b]));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
}

fn setup_harness() -> (
    TempDir,
    StudioStore,
    AuthService,
    AssetService,
    TrainingService,
) {
    let tmp = TempDir::new().unwrap();
    let store = StudioStore::open_in_memory().unwrap();
    let events = EventBus::new(32);
    let auth = AuthService::new(store.clone(), events.clone());
    let signer = MediaUrlSigner::from_secret_bytes(b"test-signing-key-32-bytes-long!!");
    let assets = AssetService::new(
        tmp.path(),
        store.clone(),
        auth.clone(),
        events,
        signer.clone(),
    );
    let training = TrainingService::new(store.clone(), auth.clone(), assets.clone(), signer);
    training
        .create_project(
            &Principal::Owner,
            &CreateProjectRequest {
                name: "reg_proj".to_owned(),
                preset: LoraPreset::Locon,
                base_model: "base.safetensors".to_owned(),
                prediction_type: PredictionType::Eps,
                trigger_word: "reg_trig".to_owned(),
                config: LoraProjectConfig::default(),
            },
        )
        .unwrap();
    (tmp, store, auth, assets, training)
}

#[test]
fn atomic_batch_user_tags_and_delete_project_cleanup() {
    let (_tmp, store, _auth, assets, training) = setup_harness();
    let a1 = assets.import_bytes(&make_png_bytes(200, 100, 80)).unwrap();
    let a2 = assets.import_bytes(&make_png_bytes(80, 120, 210)).unwrap();
    for sha in [&a1.sha256, &a2.sha256] {
        training
            .upsert_item(
                &Principal::Owner,
                "reg_proj",
                &UpsertItemRequest {
                    sha256: sha.clone(),
                    group_folder: "main".to_owned(),
                    caption_override: None,
                    excluded: false,
                    mask_rects: Vec::new(),
                },
            )
            .unwrap();
    }

    let updated = training
        .batch_update_user_tags(
            &Principal::Owner,
            "reg_proj",
            &[a1.sha256.clone(), a2.sha256.clone()],
            &["solo".to_owned(), "blue_eyes".to_owned()],
            &["blurry".to_owned()],
        )
        .unwrap();
    assert_eq!(updated, 2);
    assert_eq!(
        training
            .active_item_shas(&Principal::Owner, "reg_proj")
            .unwrap()
            .len(),
        2
    );

    store
        .with_write(|tx| {
            runtime_state::set_json(
                tx,
                "lora_calibration:reg_proj",
                &serde_json::json!({ "ok": true }),
            )?;
            runtime_state::set_json(
                tx,
                "lora_audit:reg_proj",
                &serde_json::json!({ "ok": true }),
            )?;
            Ok::<_, StoreError>(())
        })
        .unwrap();

    training
        .delete_project(&Principal::Owner, "reg_proj")
        .unwrap();
    let cal: Option<serde_json::Value> = store
        .with_read(|conn| runtime_state::get_json(conn, "lora_calibration:reg_proj"))
        .unwrap();
    let audit: Option<serde_json::Value> = store
        .with_read(|conn| runtime_state::get_json(conn, "lora_audit:reg_proj"))
        .unwrap();
    assert!(cal.is_none());
    assert!(audit.is_none());
}

#[test]
fn atomic_caption_proposal_commits_or_rolls_back() {
    let (_tmp, _store, auth, assets, training) = setup_harness();
    let a1 = assets.import_bytes(&make_png_bytes(200, 100, 80)).unwrap();
    training
        .upsert_item(
            &Principal::Owner,
            "reg_proj",
            &UpsertItemRequest {
                sha256: a1.sha256.clone(),
                group_folder: "main".to_owned(),
                caption_override: None,
                excluded: false,
                mask_rects: Vec::new(),
            },
        )
        .unwrap();

    let minted = auth
        .mint_token("cap-bot", vec![AgentCapability::LoraWrite], None)
        .unwrap();
    auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id.clone(),
        resource_kind: ResourceKind::LoraProject,
        resource_id: "reg_proj".to_owned(),
        access_level: AccessLevel::Propose,
        media_policy: MediaPolicy::MetadataOnly,
        expires_at: None,
    })
    .unwrap();
    let agent = Principal::Agent {
        token_id: minted.summary.id,
        capabilities: minted.summary.capabilities,
        expires_at: None,
    };

    let bad_prop = auth
        .create_proposal(
            &agent,
            CreateProposalRequest {
                resource_kind: ResourceKind::LoraProject,
                resource_id: "reg_proj".to_owned(),
                summary: "Wrong patch kind".to_owned(),
                patch: AgentProposalPatch::PatchScene {
                    scene_id: None,
                    title: None,
                    collection_title: None,
                    section_title: None,
                    sections: None,
                    positive: None,
                    add_tokens: Some(vec!["oops".to_owned()]),
                    remove_tokens: None,
                    negative: None,
                    add_negative: None,
                },
            },
        )
        .unwrap();
    assert!(matches!(
        training.apply_caption_proposal(&Principal::Owner, &bad_prop.id),
        Err(TrainingError::InvalidInput(_))
    ));
    assert!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))
            .unwrap()
            .iter()
            .any(|p| p.id == bad_prop.id)
    );

    let good_prop = training
        .propose_caption_edit(
            &agent,
            "reg_proj",
            &a1.sha256,
            "reg_trig, 1girl, solo",
            "Set caption",
        )
        .unwrap();
    let applied = training
        .apply_caption_proposal(&Principal::Owner, &good_prop.id)
        .unwrap();
    assert_eq!(applied.status, AgentProposalStatus::Applied);
}

#[test]
fn apply_caption_proposal_rejects_mismatched_resource_id_and_zero_row_update() {
    let (_tmp, _store, auth, assets, training) = setup_harness();
    training
        .create_project(
            &Principal::Owner,
            &CreateProjectRequest {
                name: "other_proj".to_owned(),
                preset: LoraPreset::Locon,
                base_model: "base.safetensors".to_owned(),
                prediction_type: PredictionType::Eps,
                trigger_word: "other_trig".to_owned(),
                config: LoraProjectConfig::default(),
            },
        )
        .unwrap();
    let a1 = assets.import_bytes(&make_png_bytes(100, 180, 90)).unwrap();
    training
        .upsert_item(
            &Principal::Owner,
            "other_proj",
            &UpsertItemRequest {
                sha256: a1.sha256.clone(),
                group_folder: "main".to_owned(),
                caption_override: Some("original caption".to_owned()),
                excluded: false,
                mask_rects: Vec::new(),
            },
        )
        .unwrap();

    let minted = auth
        .mint_token("cap-bot-2", vec![AgentCapability::LoraWrite], None)
        .unwrap();
    auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id.clone(),
        resource_kind: ResourceKind::LoraProject,
        resource_id: "reg_proj".to_owned(),
        access_level: AccessLevel::Propose,
        media_policy: MediaPolicy::MetadataOnly,
        expires_at: None,
    })
    .unwrap();
    let agent = Principal::Agent {
        token_id: minted.summary.id,
        capabilities: minted.summary.capabilities,
        expires_at: None,
    };

    // 1. Mismatched resource_id vs patch.project_name must fail and keep proposal Pending.
    let cross_proj = auth
        .create_proposal(
            &agent,
            CreateProposalRequest {
                resource_kind: ResourceKind::LoraProject,
                resource_id: "reg_proj".to_owned(),
                summary: "Cross-project hijack".to_owned(),
                patch: AgentProposalPatch::SetCaptionOverride {
                    project_name: "other_proj".to_owned(),
                    sha256: a1.sha256.clone(),
                    caption_override: "hijacked".to_owned(),
                },
            },
        )
        .unwrap();
    assert!(matches!(
        training.apply_caption_proposal(&Principal::Owner, &cross_proj.id),
        Err(TrainingError::InvalidInput(_))
    ));
    assert!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))
            .unwrap()
            .iter()
            .any(|p| p.id == cross_proj.id)
    );
    let other_detail = training
        .get_project_detail(&Principal::Owner, "other_proj", false)
        .unwrap();
    assert_eq!(
        other_detail.items[0].caption_override.as_deref(),
        Some("original caption")
    );

    // 2. Non-existent item row (0 rows updated) must return NotFound and roll back Pending status.
    let missing_item = training
        .propose_caption_edit(
            &agent,
            "reg_proj",
            &a1.sha256,
            "new caption",
            "Missing item in reg_proj",
        )
        .unwrap();
    assert!(matches!(
        training.apply_caption_proposal(&Principal::Owner, &missing_item.id),
        Err(TrainingError::NotFound(_))
    ));
    assert!(
        auth.list_proposals(Some(AgentProposalStatus::Pending))
            .unwrap()
            .iter()
            .any(|p| p.id == missing_item.id)
    );
}
