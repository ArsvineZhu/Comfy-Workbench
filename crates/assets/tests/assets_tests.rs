#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::io::Cursor;

use image::{ImageFormat, Rgba, RgbaImage};
use tempfile::tempdir;
use workbench_assets::{AssetError, AssetService, ThumbnailConfig, ThumbnailFormat};
use workbench_auth::{AuthError, AuthService, CreateGrantRequest, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, AssetUserTagState, MediaPolicy, Principal, ResourceKind,
};
use workbench_platform::events::EventBus;
use workbench_platform::store::StudioStore;

fn make_png(width: u32, height: u32, color: [u8; 4]) -> Vec<u8> {
    let img = RgbaImage::from_pixel(width, height, Rgba(color));
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::Png).unwrap();
    buf.into_inner()
}

fn setup() -> (tempfile::TempDir, StudioStore, AuthService, AssetService) {
    let dir = tempdir().unwrap();
    let store = StudioStore::open_in_memory().unwrap();
    let bus = EventBus::new(64);
    let auth = AuthService::new(store.clone(), bus.clone());
    let signer = MediaUrlSigner::new_random().unwrap();
    let assets = AssetService::new(dir.path(), store.clone(), auth.clone(), bus, signer);
    (dir, store, auth, assets)
}

#[test]
fn intake_principal_redaction_nsfw_and_no_host_paths() {
    let (_dir, _store, auth, assets) = setup();
    let png = make_png(64, 48, [10, 120, 220, 255]);
    let summary = assets.import_bytes(&png).unwrap();
    assert_eq!(summary.width, 64);
    assert_eq!(summary.height, 48);
    assert_eq!(summary.mime_type, "image/png");

    // Owner gets full detail + signed media URL, zero host path in JSON
    let owner_detail = assets
        .get_detail(&Principal::Owner, &summary.sha256)
        .unwrap();
    assert!(!owner_detail.redacted);
    assert!(owner_detail.media_url.is_some());
    let serialized = serde_json::to_string(&owner_detail).unwrap();
    assert!(!serialized.contains("blobs"));
    assert!(!serialized.contains(":\\"));

    // Ungranted agent gets GRANT_REQUIRED
    let minted = auth
        .mint_token("Vision agent", vec![AgentCapability::AssetRead], None)
        .unwrap();
    let agent = auth.verify_token(&minted.token).unwrap();
    assert!(matches!(
        assets.get_detail(&agent, &summary.sha256),
        Err(AssetError::Auth(AuthError::GrantRequired(_)))
    ));

    // Grant MetadataOnly -> detail redacted, bytes denied
    let g1 = auth
        .grant_resource(CreateGrantRequest {
            token_id: minted.summary.id.clone(),
            resource_kind: ResourceKind::Asset,
            resource_id: summary.sha256.clone(),
            access_level: AccessLevel::Read,
            media_policy: MediaPolicy::MetadataOnly,
            expires_at: None,
        })
        .unwrap();
    let meta_detail = assets.get_detail(&agent, &summary.sha256).unwrap();
    assert!(meta_detail.redacted);
    assert!(meta_detail.media_url.is_none());
    assert!(matches!(
        assets.read_bytes(&agent, &summary.sha256),
        Err(AssetError::MediaRedacted { .. })
    ));

    // Upgrade to SafeImagesOnly -> safe asset readable, NSFW redacted
    auth.revoke_grant(&g1.id).unwrap();
    auth.grant_resource(CreateGrantRequest {
        token_id: minted.summary.id.clone(),
        resource_kind: ResourceKind::Asset,
        resource_id: summary.sha256.clone(),
        access_level: AccessLevel::Read,
        media_policy: MediaPolicy::SafeImagesOnly,
        expires_at: None,
    })
    .unwrap();
    let (bytes, mime) = assets.read_bytes(&agent, &summary.sha256).unwrap();
    assert_eq!(bytes, png);
    assert_eq!(mime, "image/png");

    assets
        .set_nsfw_verdict(&summary.sha256, true, "explicit", 0.98, "pixai")
        .unwrap();
    let nsfw_detail = assets.get_detail(&agent, &summary.sha256).unwrap();
    assert!(nsfw_detail.redacted);
    assert!(matches!(
        assets.read_bytes(&agent, &summary.sha256),
        Err(AssetError::MediaRedacted { is_nsfw: true, .. })
    ));
}

#[test]
fn thumbnails_lru_eviction_user_tags_and_orphan_gc() {
    let (dir, _store, auth, base_assets) = setup();
    let assets = base_assets.with_thumbnail_config(ThumbnailConfig {
        max_bytes: 1024 * 1024,
        max_files: 1,
        format: ThumbnailFormat::Webp,
    });

    let a1 = assets
        .import_bytes(&make_png(128, 128, [255, 0, 0, 255]))
        .unwrap();
    let a2 = assets
        .import_bytes(&make_png(128, 128, [0, 255, 0, 255]))
        .unwrap();

    // Generate two thumbnails with max_files = 1 -> LRU evicts first file
    let (thumb1, mime1) = assets
        .thumbnail_bytes(&Principal::Owner, &a1.sha256, 64)
        .unwrap();
    assert!(!thumb1.is_empty());
    assert_eq!(mime1, "image/webp");
    std::thread::sleep(std::time::Duration::from_millis(25));
    let (thumb2, _) = assets
        .thumbnail_bytes(&Principal::Owner, &a2.sha256, 64)
        .unwrap();
    assert!(!thumb2.is_empty());
    let thumbs_count = std::fs::read_dir(dir.path().join(".cache/thumbs"))
        .unwrap()
        .count();
    assert_eq!(thumbs_count, 1);

    // User tags revisions
    let added = assets
        .set_user_tag(&a1.sha256, "blue_eyes", AssetUserTagState::Added)
        .unwrap();
    assert_eq!(added.state, AssetUserTagState::Added);
    let removed = assets
        .set_user_tag(&a1.sha256, "blue_eyes", AssetUserTagState::Removed)
        .unwrap();
    assert_eq!(removed.state, AssetUserTagState::Removed);
    let detail = assets.get_detail(&Principal::Owner, &a1.sha256).unwrap();
    assert_eq!(detail.user_tags.len(), 1);
    assert_eq!(detail.user_tags[0].state, AssetUserTagState::Removed);

    // Vision workspace protects a1 from orphan GC, while unreferenced a2 is removed
    assets.add_to_vision_workspace(&a1.sha256).unwrap();
    assert!(assets.find_references(&a1.sha256).unwrap().is_referenced());
    assert!(!assets.find_references(&a2.sha256).unwrap().is_referenced());
    let gc = assets.gc_orphans().unwrap();
    assert_eq!(gc.removed_assets, vec![a2.sha256.clone()]);
    assert!(assets.get_detail(&Principal::Owner, &a1.sha256).is_ok());
    assert!(matches!(
        assets.get_detail(&Principal::Owner, &a2.sha256),
        Err(AssetError::NotFound(_))
    ));
    let _ = auth;
}

#[test]
fn nsfw_fast_visual_never_overwrites_authoritative_pixai_verdict() {
    let (_dir, _store, _auth, assets) = setup();
    let first_img = assets
        .import_bytes(&make_png(32, 32, [240, 180, 160, 255]))
        .unwrap();

    // 1. Authoritative PixAI verdict marks image NSFW
    assets
        .set_nsfw_verdict(&first_img.sha256, true, "explicit", 0.96, "pixai")
        .unwrap();
    // 2. Subsequent fast_visual write claiming safe MUST NOT overwrite pixai verdict
    assets
        .set_nsfw_verdict(&first_img.sha256, false, "safe", 0.05, "fast_visual")
        .unwrap();
    let preserved = assets
        .nsfw_verdict(&first_img.sha256)
        .unwrap()
        .expect("verdict must exist");
    assert!(preserved.is_nsfw);
    assert_eq!(preserved.source, "pixai");
    assert_eq!(preserved.level, "explicit");

    // 3. Another image starting with fast_visual CAN be upgraded by pixai
    let second_img = assets
        .import_bytes(&make_png(32, 32, [10, 20, 30, 255]))
        .unwrap();
    assets
        .set_nsfw_verdict(&second_img.sha256, false, "safe", 0.01, "fast_visual")
        .unwrap();
    assets
        .set_nsfw_verdict(&second_img.sha256, true, "explicit", 0.92, "pixai")
        .unwrap();
    let upgraded = assets
        .nsfw_verdict(&second_img.sha256)
        .unwrap()
        .expect("upgraded verdict must exist");
    assert!(upgraded.is_nsfw);
    assert_eq!(upgraded.source, "pixai");

    // 3b. Manual override takes top priority and cannot be overwritten by pixai
    assets
        .set_nsfw_verdict(&second_img.sha256, false, "safe", 1.0, "manual")
        .unwrap();
    assets
        .set_nsfw_verdict(&second_img.sha256, true, "explicit", 0.99, "pixai")
        .unwrap();
    let manual = assets
        .nsfw_verdict(&second_img.sha256)
        .unwrap()
        .expect("manual verdict must exist");
    assert!(!manual.is_nsfw);
    assert_eq!(manual.source, "manual");
    assert_eq!(manual.level, "safe");

    // 4. delete_asset removes DB row, media_nsfw_cache, blob, and thumbnails
    let _ = assets
        .thumbnail_bytes(&Principal::Owner, &first_img.sha256, 64)
        .unwrap();
    assert!(assets.delete_asset(&first_img.sha256).unwrap());
    assert!(assets.nsfw_verdict(&first_img.sha256).unwrap().is_none());
    assert!(matches!(
        assets.get_detail(&Principal::Owner, &first_img.sha256),
        Err(AssetError::NotFound(_))
    ));
}
