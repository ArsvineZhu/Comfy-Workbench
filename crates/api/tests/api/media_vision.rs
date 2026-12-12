use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use axum::Router;
use axum::extract::Query;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get;
use reqwest::Method;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use workbench_contracts::{
    AccessLevel, AgentCapability, DeleteMediaFileResponse, MediaPolicy, NsfwCheckResponse,
    ResourceKind, StudioMediaListResponse,
};
use workbench_platform::files::mask_path;

use crate::common::{OWNER_TOKEN, TINY_PNG, make_jpeg_bytes, spawn_server};

#[tokio::test]
async fn signed_media_hmac_mask_url_and_nsfw_gating() {
    let srv = spawn_server().await;

    let added: Value = srv
        .client
        .post(format!("{}/api/vision/workspace", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .body(TINY_PNG.to_vec())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sha = added["sha256"].as_str().unwrap().to_owned();
    assert!(
        added["imageUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );
    assert!(
        added["thumbUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/thumb/")
    );
    assert!(added.get("maskUrl").is_none());

    let mpath = mask_path(&srv.services.data_dir, &sha).unwrap();
    fs::create_dir_all(mpath.parent().unwrap()).unwrap();
    fs::write(&mpath, TINY_PNG).unwrap();

    // AssetDetail exposes signed maskUrl when subject mask exists.
    let detail = srv.get_ok(&format!("/api/assets/{sha}"), OWNER_TOKEN).await;
    assert!(
        detail["maskUrl"]
            .as_str()
            .unwrap()
            .starts_with(&format!("/api/media/mask/{sha}?"))
    );

    let urls = srv
        .get_ok(&format!("/api/assets/{sha}/signed-urls"), OWNER_TOKEN)
        .await;
    let blob_url = urls["blobUrl"].as_str().unwrap().to_owned();
    let thumb_url = urls["thumbUrl"].as_str().unwrap().to_owned();
    let mask_url = urls["maskUrl"].as_str().unwrap().to_owned();
    assert!(!mask_url.contains("token="));

    let blob_resp = srv.get_raw(&blob_url).await;
    assert_eq!(blob_resp.status(), 200);
    assert_eq!(blob_resp.bytes().await.unwrap().as_ref(), TINY_PNG);
    assert_eq!(srv.get_raw(&thumb_url).await.status(), 200);
    let mask_resp = srv.get_raw(&mask_url).await;
    assert_eq!(mask_resp.status(), 200);
    assert_eq!(mask_resp.bytes().await.unwrap().as_ref(), TINY_PNG);

    assert_eq!(srv.get_raw(&format!("{blob_url}00")).await.status(), 401);
    assert_eq!(
        srv.get_raw(&format!("/api/media/blob/{sha}?token={OWNER_TOKEN}"))
            .await
            .status(),
        401
    );
    assert_eq!(
        srv.get_raw(&format!("/api/media/mask/{sha}?token={OWNER_TOKEN}"))
            .await
            .status(),
        401
    );

    srv.services
        .assets
        .set_nsfw_verdict(&sha, true, "explicit", 0.99, "pixai")
        .unwrap();
    let agent = srv
        .mint_agent("mask-agent", vec![AgentCapability::AssetRead])
        .await;
    srv.grant(
        &agent.summary.id,
        ResourceKind::Asset,
        &sha,
        AccessLevel::Read,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    let ws = srv.get_ok("/api/vision/workspace", &agent.token).await;
    assert_eq!(ws.as_array().unwrap().len(), 1);
    assert!(ws[0].get("imageUrl").is_none());
    assert!(ws[0].get("maskUrl").is_none());

    for path_prefix in ["/api/media/blob/", "/api/media/mask/"] {
        let safe_signed = srv
            .services
            .signer
            .sign_media_path(
                &format!("{path_prefix}{sha}"),
                &sha,
                MediaPolicy::SafeImagesOnly,
                Duration::from_mins(5),
            )
            .unwrap();
        assert_eq!(srv.get_raw(&safe_signed).await.status(), 403);
    }

    assert_eq!(
        srv.req(
            Method::DELETE,
            &format!("/api/vision/workspace/{sha}"),
            &agent.token,
            None,
        )
        .await
        .status(),
        403
    );
    let del_ok = srv
        .ok(
            Method::DELETE,
            &format!("/api/vision/workspace/{sha}"),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(del_ok["ok"], true);
    let readded = srv
        .post_ok(
            "/api/vision/workspace",
            OWNER_TOKEN,
            json!({ "sha256": sha }),
        )
        .await;
    assert_eq!(readded["sha256"], sha);
}

#[tokio::test]
async fn vision_watermarks_character_colors_and_nsfw_check() {
    let srv = spawn_server().await;
    let sha = srv.services.assets.import_bytes(TINY_PNG).unwrap().sha256;
    srv.services
        .assets
        .set_nsfw_verdict(&sha, false, "safe", 0.02, "pixai")
        .unwrap();
    let agent = srv
        .mint_agent("wm-agent", vec![AgentCapability::AssetRead])
        .await;

    let ungranted = srv
        .req(
            Method::GET,
            &format!("/api/vision/watermarks/{sha}"),
            &agent.token,
            None,
        )
        .await;
    assert_eq!(ungranted.status(), 403);
    assert_eq!(
        ungranted.json::<Value>().await.unwrap()["code"],
        "GRANT_REQUIRED"
    );

    let _ = srv
        .ok(
            Method::PUT,
            &format!("/api/assets/{sha}/watermarks"),
            OWNER_TOKEN,
            Some(json!({ "regions": [{ "x": 0.1, "y": 0.2, "w": 0.3, "h": 0.15 }] })),
        )
        .await;
    srv.grant(
        &agent.summary.id,
        ResourceKind::Asset,
        &sha,
        AccessLevel::Read,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    let wm = srv
        .get_ok(&format!("/api/vision/watermarks/{sha}"), &agent.token)
        .await;
    assert_eq!(wm["maskRects"].as_array().unwrap().len(), 1);

    let colors = srv
        .get_ok(&format!("/api/vision/character-colors/{sha}"), &agent.token)
        .await;
    assert!(colors["colors"].is_null());

    let dismiss = srv
        .ok(
            Method::DELETE,
            &format!("/api/vision/watermarks/{sha}/suggestions"),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(dismiss["ok"], true);

    let untagged_sha = srv
        .services
        .assets
        .import_bytes(&crate::common::make_png_64())
        .unwrap()
        .sha256;
    let check_raw = srv
        .post_ok(
            "/api/vision/nsfw/check",
            OWNER_TOKEN,
            json!({ "shas": [sha, untagged_sha] }),
        )
        .await;
    assert!(check_raw.get("enqueuedJobId").is_none());
    let check: NsfwCheckResponse = serde_json::from_value(check_raw).unwrap();
    assert!(!check.results[&sha].as_ref().unwrap().is_nsfw);
    let untagged_verdict = check.results[&untagged_sha]
        .as_ref()
        .expect("untagged PNG without prompt metadata should fall back to fast_visual");
    assert_eq!(untagged_verdict.source, "fast_visual");
    assert!(untagged_verdict.is_nsfw);

    // Agent cannot set manual NSFW override (Owner-only).
    let agent_override = srv
        .req(
            Method::PUT,
            &format!("/api/vision/nsfw/{untagged_sha}"),
            &agent.token,
            Some(json!({ "isNsfw": true })),
        )
        .await;
    assert_eq!(agent_override.status(), StatusCode::FORBIDDEN);

    // Owner manual NSFW override persists with source = "manual" and is returned by nsfw/check.
    let marked_safe = srv
        .ok(
            Method::PUT,
            &format!("/api/vision/nsfw/{untagged_sha}"),
            OWNER_TOKEN,
            Some(json!({ "isNsfw": false })),
        )
        .await;
    assert_eq!(marked_safe["isNsfw"], false);
    assert_eq!(marked_safe["source"], "manual");

    let check_after_raw = srv
        .post_ok(
            "/api/vision/nsfw/check",
            OWNER_TOKEN,
            json!({ "shas": [untagged_sha] }),
        )
        .await;
    let check_after: NsfwCheckResponse = serde_json::from_value(check_after_raw).unwrap();
    let manual_verdict = check_after.results[&untagged_sha].as_ref().unwrap();
    assert!(!manual_verdict.is_nsfw);
    assert_eq!(manual_verdict.source, "manual");

    let marked_nsfw = srv
        .ok(
            Method::PUT,
            &format!("/api/vision/nsfw/{untagged_sha}"),
            OWNER_TOKEN,
            Some(json!({ "isNsfw": true })),
        )
        .await;
    assert_eq!(marked_nsfw["isNsfw"], true);
    assert_eq!(marked_nsfw["source"], "manual");
}

#[tokio::test]
async fn studio_media_upload_metadata_delete_vision_remote_view_and_ssrf_guard() {
    let srv = spawn_server().await;
    let agent = srv
        .mint_agent(
            "media-agent",
            vec![AgentCapability::AssetRead, AgentCapability::MetaRead],
        )
        .await;

    let uploaded: Value = srv
        .client
        .post(format!("{}/api/studio/media/upload", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .body(make_jpeg_bytes())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sha = uploaded["sha256"].as_str().unwrap().to_owned();
    assert!(
        uploaded["mediaUrl"]
            .as_str()
            .unwrap()
            .contains("/api/media/blob/")
    );

    let gallery: StudioMediaListResponse = srv
        .get_json("/api/studio/media/images?source=stored", OWNER_TOKEN)
        .await;
    assert_eq!(gallery.items.len(), 1);
    assert!(
        Path::new(&gallery.items[0].name)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("jpg"))
    );

    srv.grant(
        &agent.summary.id,
        ResourceKind::Asset,
        &sha,
        AccessLevel::Read,
        MediaPolicy::SafeImagesOnly,
    )
    .await;

    // PNG/EXIF metadata & vision promotion & remote-view strictly owner-only.
    assert_eq!(
        srv.req(
            Method::GET,
            &format!("/api/studio/media/metadata?sha256={sha}"),
            &agent.token,
            None,
        )
        .await
        .status(),
        403
    );
    assert_eq!(
        srv.req(
            Method::GET,
            &format!("/api/studio/media/metadata?sha256={sha}"),
            OWNER_TOKEN,
            None,
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        srv.req(
            Method::POST,
            "/api/studio/media/vision",
            &agent.token,
            Some(json!({ "sha256": sha })),
        )
        .await
        .status(),
        403
    );
    let owner_vis = srv
        .post_ok(
            "/api/studio/media/vision",
            OWNER_TOKEN,
            json!({ "sha256": sha }),
        )
        .await;
    assert_eq!(owner_vis["asset"]["inVisionWorkspace"], true);

    assert_eq!(
        srv.req(
            Method::GET,
            "/api/studio/media/remote-view?scope=output&path=test.png",
            &agent.token,
            None,
        )
        .await
        .status(),
        403
    );

    let models = srv
        .get_ok("/api/studio/media/models?kind=checkpoint", &agent.token)
        .await;
    assert_eq!(models["kind"], "checkpoint");

    // SSRF guard: non-loopback ComfyUI instance rejected on /api/studio/media/sync.
    let ssrf_resp = srv
        .req(
            Method::POST,
            "/api/studio/media/sync",
            OWNER_TOKEN,
            Some(json!({ "instance": "http://example.com:8188" })),
        )
        .await;
    assert!(
        ssrf_resp.status() == 400 || ssrf_resp.status() == 403,
        "expected SSRF rejection (400/403), got {}",
        ssrf_resp.status()
    );

    let del: DeleteMediaFileResponse = srv
        .delete_json(&format!("/api/studio/media/file?sha256={sha}"), OWNER_TOKEN)
        .await;
    assert!(del.ok && del.deleted);

    // Remote view accepts temp scope while gallery remains restricted to output|input.
    let mock_comfy = Router::new().route(
        "/view",
        get(|Query(params): Query<HashMap<String, String>>| async move {
            if params.get("type").map(String::as_str) == Some("temp")
                && params.get("filename").map(String::as_str) == Some("preview_01.png")
            {
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "image/png")],
                    TINY_PNG.to_vec(),
                )
                    .into_response()
            } else {
                (StatusCode::NOT_FOUND, "not found").into_response()
            }
        }),
    );
    let comfy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let comfy_addr = comfy_listener.local_addr().unwrap();
    let comfy_handle = tokio::spawn(async move {
        let _ = axum::serve(comfy_listener, mock_comfy).await;
    });
    let encoded_instance = format!("http%3A%2F%2F{comfy_addr}");
    let view_resp = srv
        .req(
            Method::GET,
            &format!("/api/studio/media/remote-view?scope=temp&path=preview_01.png&instance={encoded_instance}"),
            OWNER_TOKEN,
            None,
        )
        .await;
    assert_eq!(view_resp.status(), 200);
    assert_eq!(view_resp.bytes().await.unwrap().as_ref(), TINY_PNG);
    assert_eq!(
        srv.req(
            Method::GET,
            "/api/studio/media/images?scope=temp",
            OWNER_TOKEN,
            None,
        )
        .await
        .status(),
        400
    );
    comfy_handle.abort();
}

#[tokio::test]
async fn import_asset_accepts_png_larger_than_default_2mib_limit() {
    let srv = spawn_server().await;
    let mut img = image::RgbImage::new(1024, 1024);
    let mut state: u32 = 0x1234_5678;
    for px in img.pixels_mut() {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let r = (state >> 24) as u8;
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let g = (state >> 24) as u8;
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let b = (state >> 24) as u8;
        *px = image::Rgb([r, g, b]);
    }
    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Png).unwrap();
    let png_bytes = buf.into_inner();
    assert!(
        png_bytes.len() > 2 * 1024 * 1024,
        "test fixture must exceed Axum 2 MiB default body limit, got {} bytes",
        png_bytes.len()
    );

    let resp = srv
        .client
        .post(format!("{}/api/assets/import", srv.base_url))
        .header("authorization", format!("Bearer {OWNER_TOKEN}"))
        .header("content-type", "image/png")
        .body(png_bytes)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let summary: Value = resp.json().await.unwrap();
    assert_eq!(summary["sha256"].as_str().map(str::len), Some(64));
}
