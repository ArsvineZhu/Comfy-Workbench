mod media;
mod vision_tools;

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::handler::Handler;
use axum::routing::{delete, get, post, put};
use serde::Deserialize;
use workbench_contracts::{
    AssetDetail, AssetUserTagState, SignedAssetSummary, UpdateAssetTagsPayload,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

use self::media::asset_signed_urls;
pub use self::media::media_router;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListAssetsQuery {
    #[serde(default)]
    vision_only: bool,
    limit: Option<usize>,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/assets", get(list_assets))
        .route(
            "/api/assets/import",
            post(import_asset).layer(DefaultBodyLimit::max(crate::MAX_IMAGE_UPLOAD_BYTES)),
        )
        .route("/api/assets/{sha}", get(get_asset))
        .route("/api/assets/{sha}/signed-urls", get(asset_signed_urls))
        .route("/api/assets/{sha}/tags", put(update_asset_tags))
        .route(
            "/api/assets/{sha}/watermarks",
            put(vision_tools::update_watermarks),
        )
        .route(
            "/api/vision/workspace",
            get(vision_tools::list_vision_workspace).post(
                vision_tools::add_vision_workspace
                    .layer(DefaultBodyLimit::max(crate::MAX_IMAGE_UPLOAD_BYTES)),
            ),
        )
        .route(
            "/api/vision/workspace/{sha}",
            delete(vision_tools::remove_vision_workspace),
        )
        .route(
            "/api/vision/character-colors/{sha}",
            get(vision_tools::get_character_colors).post(vision_tools::extract_character_colors),
        )
        .route(
            "/api/vision/watermarks/{sha}",
            get(vision_tools::get_watermarks),
        )
        .route(
            "/api/vision/watermarks/{sha}/detect",
            post(vision_tools::detect_watermarks),
        )
        .route(
            "/api/vision/watermarks/{sha}/suggestions",
            delete(vision_tools::dismiss_watermark_suggestions),
        )
        .route("/api/vision/analyze", post(vision_tools::vision_analyze))
        .route(
            "/api/vision/recompute-palette",
            post(vision_tools::recompute_palette),
        )
        .route("/api/vision/nsfw/check", post(vision_tools::nsfw_check))
        .route(
            "/api/vision/nsfw/{sha}",
            put(vision_tools::set_nsfw_override),
        )
        .route(
            "/api/vision/nsfw-scan",
            post(vision_tools::enqueue_nsfw_scan),
        )
}

async fn list_assets(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListAssetsQuery>,
) -> ApiResult<Json<Vec<SignedAssetSummary>>> {
    let mut items = state
        .services
        .assets
        .list_summaries(&principal, query.vision_only)?;
    if let Some(limit) = query.limit {
        items.truncate(limit);
    }
    Ok(Json(
        state.services.assets.sign_summaries(&principal, items)?,
    ))
}

async fn import_asset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    body: Bytes,
) -> ApiResult<Json<SignedAssetSummary>> {
    require_owner(&principal)?;
    if body.is_empty() {
        return Err(ApiResponseError::bad_request("empty image payload"));
    }
    let summary = state
        .services
        .assets
        .import_bytes_async(body.to_vec())
        .await?;
    Ok(Json(
        state.services.assets.sign_summary(&principal, summary)?,
    ))
}

async fn get_asset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<AssetDetail>> {
    Ok(Json(state.services.assets.get_detail(&principal, &sha)?))
}

async fn update_asset_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
    Json(payload): Json<UpdateAssetTagsPayload>,
) -> ApiResult<Json<AssetDetail>> {
    require_owner(&principal)?;
    if let (Some(tag), Some(raw_state)) = (payload.tag.as_deref(), payload.state.as_deref()) {
        match raw_state.trim().to_ascii_lowercase().as_str() {
            "added" => {
                let _ = state
                    .services
                    .assets
                    .set_user_tag(&sha, tag, AssetUserTagState::Added)?;
            }
            "removed" => {
                let _ =
                    state
                        .services
                        .assets
                        .set_user_tag(&sha, tag, AssetUserTagState::Removed)?;
            }
            "clear" | "cleared" => {
                let _ = state.services.assets.clear_user_tag(&sha, tag)?;
            }
            other => {
                return Err(ApiResponseError::bad_request(format!(
                    "unsupported tag state '{other}'"
                )));
            }
        }
    }
    for tag in &payload.added {
        let _ = state
            .services
            .assets
            .set_user_tag(&sha, tag, AssetUserTagState::Added)?;
    }
    for tag in &payload.removed {
        let _ = state
            .services
            .assets
            .set_user_tag(&sha, tag, AssetUserTagState::Removed)?;
    }
    for tag in &payload.cleared {
        let _ = state.services.assets.clear_user_tag(&sha, tag)?;
    }
    Ok(Json(state.services.assets.get_detail(&principal, &sha)?))
}
