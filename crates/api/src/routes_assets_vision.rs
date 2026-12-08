use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use chrono::Utc;
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, AssetDetail, AssetPalette, AssetSummary, AssetUserTagState, JobSnapshot,
    MediaSignedUrls, Principal, ResourceKind, VisionAnalysisResult, VisionAnalyzeRequest,
    WatermarkRegionRect,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, has_forbidden_query_token, require_owner};

const SIGNED_MEDIA_TTL: Duration = Duration::from_mins(15);
const DEFAULT_THUMB_DIM: u32 = 384;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListAssetsQuery {
    #[serde(default)]
    vision_only: bool,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAssetTagsPayload {
    #[serde(default)]
    added: Vec<String>,
    #[serde(default)]
    removed: Vec<String>,
    #[serde(default)]
    cleared: Vec<String>,
    tag: Option<String>,
    state: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VisionAnalyzePayload {
    sha256: String,
    #[serde(flatten)]
    request: VisionAnalyzeRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecomputePalettePayload {
    sha256: String,
    #[serde(default = "default_true")]
    use_subject_mask: bool,
    threshold: Option<f64>,
    color_count: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatermarksPayload {
    regions: Vec<WatermarkRegionRect>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NsfwScanPayload {
    sha256s: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct SignedMediaQuery {
    sig: Option<String>,
    exp: Option<i64>,
    policy: Option<String>,
    pol: Option<String>,
    max_dim: Option<u32>,
}

const fn default_true() -> bool {
    true
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/assets", get(list_assets))
        .route("/api/assets/import", post(import_asset))
        .route("/api/assets/{sha}", get(get_asset))
        .route("/api/assets/{sha}/signed-urls", get(asset_signed_urls))
        .route("/api/assets/{sha}/tags", put(update_asset_tags))
        .route("/api/assets/{sha}/watermarks", put(update_watermarks))
        .route("/api/vision/analyze", post(vision_analyze))
        .route("/api/vision/recompute-palette", post(recompute_palette))
        .route("/api/vision/nsfw-scan", post(enqueue_nsfw_scan))
}

/// HMAC-signed media endpoints mounted outside Bearer/cookie middleware.
/// Strictly rejects `?token=` query auth and verifies `MediaUrlSigner` signature + policy.
pub fn media_router() -> Router<ApiState> {
    Router::new()
        .route("/api/media/blob/{sha}", get(serve_media_blob))
        .route("/api/media/thumb/{sha}", get(serve_media_thumb))
        .route("/api/v2/assets/{sha}/bytes", get(serve_media_blob))
        .route("/api/v2/assets/{sha}/thumb", get(serve_media_thumb))
}

async fn list_assets(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListAssetsQuery>,
) -> ApiResult<Json<Vec<AssetSummary>>> {
    let mut items = state
        .services
        .assets
        .list_summaries(&principal, query.vision_only)?;
    if let Some(limit) = query.limit {
        items.truncate(limit);
    }
    Ok(Json(items))
}

async fn import_asset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    body: Bytes,
) -> ApiResult<Json<AssetSummary>> {
    require_owner(&principal)?;
    if body.is_empty() {
        return Err(ApiResponseError::bad_request("empty image payload"));
    }
    Ok(Json(state.services.assets.import_bytes(&body)?))
}

async fn get_asset(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<AssetDetail>> {
    Ok(Json(state.services.assets.get_detail(&principal, &sha)?))
}

async fn asset_signed_urls(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<MediaSignedUrls>> {
    let scope = state.services.auth.check_access(
        &principal,
        ResourceKind::Asset,
        &sha,
        AccessLevel::Read,
    )?;
    let is_nsfw = state.services.assets.is_nsfw(&sha)?;
    if !scope.can_read_image_bytes(is_nsfw) {
        return Err(ApiResponseError::forbidden(
            "Media policy forbids image access for this asset",
        ));
    }
    let clean = sha.to_ascii_lowercase();
    let blob_url = state.services.signer.sign_media_path(
        &format!("/api/media/blob/{clean}"),
        &clean,
        scope.media_policy,
        SIGNED_MEDIA_TTL,
    )?;
    let thumb_url = state.services.signer.sign_media_path(
        &format!("/api/media/thumb/{clean}"),
        &clean,
        scope.media_policy,
        SIGNED_MEDIA_TTL,
    )?;
    let expires_at = Utc::now()
        + chrono::Duration::seconds(i64::try_from(SIGNED_MEDIA_TTL.as_secs()).unwrap_or(900));
    Ok(Json(MediaSignedUrls {
        blob_url,
        thumb_url,
        policy: scope.media_policy,
        expires_at,
    }))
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

async fn vision_analyze(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<VisionAnalyzePayload>,
) -> ApiResult<Json<VisionAnalysisResult>> {
    let result = state
        .services
        .vision
        .analyze_asset(
            &principal,
            &payload.sha256,
            &payload.request,
            CancellationToken::new(),
        )
        .await?;
    Ok(Json(result))
}

async fn recompute_palette(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<RecomputePalettePayload>,
) -> ApiResult<Json<AssetPalette>> {
    let palette = state
        .services
        .vision
        .recompute_palette(
            &principal,
            &payload.sha256,
            payload.use_subject_mask,
            payload.threshold,
            payload.color_count,
            CancellationToken::new(),
        )
        .await?;
    Ok(Json(palette))
}

async fn update_watermarks(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
    Json(payload): Json<WatermarksPayload>,
) -> ApiResult<Json<Vec<WatermarkRegionRect>>> {
    let saved = state
        .services
        .vision
        .save_watermark_regions(&principal, &sha, &payload.regions)?;
    Ok(Json(saved))
}

async fn enqueue_nsfw_scan(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<NsfwScanPayload>,
) -> ApiResult<Json<JobSnapshot>> {
    let snapshot = state
        .services
        .nsfw_queue
        .enqueue_scan(&principal, &payload.sha256s)?;
    let queue = state.services.nsfw_queue.clone();
    let job_id = snapshot.id.clone();
    let shas = payload.sha256s;
    tokio::spawn(async move {
        let _ = queue.run_scan_job(&job_id, &shas).await;
    });
    Ok(Json(snapshot))
}

fn verify_signed_media(
    state: &ApiState,
    uri: &Uri,
    sha: &str,
    query: &SignedMediaQuery,
) -> ApiResult<workbench_auth::SignedMediaClaims> {
    if has_forbidden_query_token(uri) {
        return Err(ApiResponseError::unauthorized(
            "Query-string ?token= authentication is forbidden on media endpoints",
        ));
    }
    let sig = query
        .sig
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiResponseError::unauthorized("Missing signed media 'sig' parameter"))?;
    let exp = query
        .exp
        .ok_or_else(|| ApiResponseError::unauthorized("Missing signed media 'exp' parameter"))?;
    let policy_raw = query
        .policy
        .as_deref()
        .or(query.pol.as_deref())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiResponseError::unauthorized("Missing signed media 'policy' parameter"))?;

    Ok(state.services.signer.verify(sha, policy_raw, exp, sig)?)
}

fn binary_media_response(bytes: Vec<u8>, mime_type: &str) -> Response {
    let mut resp = (StatusCode::OK, bytes).into_response();
    if let Ok(ct) = HeaderValue::from_str(mime_type) {
        resp.headers_mut().insert(CONTENT_TYPE, ct);
    }
    resp.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300"),
    );
    resp
}

async fn serve_media_blob(
    State(state): State<ApiState>,
    uri: Uri,
    Path(sha): Path<String>,
    Query(query): Query<SignedMediaQuery>,
) -> ApiResult<Response> {
    let claims = verify_signed_media(&state, &uri, &sha, &query)?;
    let (bytes, mime) = state
        .services
        .assets
        .read_bytes_signed(&claims.sha256, claims.media_policy)?;
    Ok(binary_media_response(bytes, &mime))
}

async fn serve_media_thumb(
    State(state): State<ApiState>,
    uri: Uri,
    Path(sha): Path<String>,
    Query(query): Query<SignedMediaQuery>,
) -> ApiResult<Response> {
    let claims = verify_signed_media(&state, &uri, &sha, &query)?;
    // Enforce signed MediaPolicy + NSFW gating before building/serving thumbnail bytes.
    let _ = state
        .services
        .assets
        .read_bytes_signed(&claims.sha256, claims.media_policy)?;
    let max_dim = query.max_dim.unwrap_or(DEFAULT_THUMB_DIM).clamp(32, 2048);
    let (bytes, mime) =
        state
            .services
            .assets
            .thumbnail_bytes(&Principal::Owner, &claims.sha256, max_dim)?;
    Ok(binary_media_response(bytes, &mime))
}
