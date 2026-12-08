use std::io::Cursor;

use image::{ImageFormat, Rgb, RgbImage};
use tempfile::TempDir;
use workbench_assets::AssetService;
use workbench_auth::{AuthService, MediaUrlSigner};
use workbench_contracts::{LoraPreset, PredictionType, Principal, WatermarkRegionRect};
use workbench_platform::events::EventBus;
use workbench_platform::store::StudioStore;
use workbench_training::{
    CreateProjectRequest, FieldPatch, LoraProjectConfig, PatchItemRequest, TrainingService,
    UpsertItemRequest,
};

#[test]
fn patch_item_preserves_omitted_fields_and_clears_explicit_caption()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    let store = StudioStore::open_in_memory()?;
    let events = EventBus::new(64);
    let auth = AuthService::new(store.clone(), events.clone());
    let signer = MediaUrlSigner::from_secret_bytes(b"test-signing-key-32-bytes-long!!");
    let assets = AssetService::new(
        tmp.path(),
        store.clone(),
        auth.clone(),
        events,
        signer.clone(),
    );
    let training = TrainingService::new(store, auth, assets.clone(), signer);

    let _ = training.create_project(
        &Principal::Owner,
        &CreateProjectRequest {
            name: "patch_proj".to_owned(),
            preset: LoraPreset::Locon,
            base_model: "base.safetensors".to_owned(),
            prediction_type: PredictionType::Eps,
            trigger_word: "alice".to_owned(),
            config: LoraProjectConfig::default(),
        },
    )?;

    let img = RgbImage::from_pixel(64, 64, Rgb([210, 170, 150]));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png)?;
    let asset = assets.import_bytes(&buf.into_inner())?;

    training.upsert_item(
        &Principal::Owner,
        "patch_proj",
        &UpsertItemRequest {
            sha256: asset.sha256.clone(),
            group_folder: "portraits".to_owned(),
            caption_override: Some("alice, 1girl, smile".to_owned()),
            excluded: true,
            mask_rects: vec![WatermarkRegionRect {
                x: 0.1,
                y: 0.2,
                w: 0.3,
                h: 0.4,
            }],
        },
    )?;

    training.patch_item(
        &Principal::Owner,
        "patch_proj",
        &asset.sha256,
        &PatchItemRequest {
            caption_override: FieldPatch::Set("alice_edited, 1girl".to_owned()),
            ..PatchItemRequest::default()
        },
    )?;
    let detail = training.get_project_detail(&Principal::Owner, "patch_proj", false)?;
    assert_eq!(detail.items[0].group_folder, "portraits");
    assert!(detail.items[0].excluded);
    assert_eq!(
        detail.items[0].caption_override.as_deref(),
        Some("alice_edited, 1girl")
    );
    assert_eq!(detail.items[0].mask_rects.len(), 1);
    assert!(
        detail.items[0]
            .media_url
            .as_deref()
            .is_some_and(|u| u.starts_with("/api/media/blob/"))
    );

    training.patch_item(
        &Principal::Owner,
        "patch_proj",
        &asset.sha256,
        &PatchItemRequest {
            caption_override: FieldPatch::Clear,
            ..PatchItemRequest::default()
        },
    )?;
    let cleared = training.get_project_detail(&Principal::Owner, "patch_proj", false)?;
    assert!(cleared.items[0].caption_override.is_none());
    Ok(())
}
