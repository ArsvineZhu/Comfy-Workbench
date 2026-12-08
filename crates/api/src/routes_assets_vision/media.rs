use std::fs;
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderValue};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use workbench_contracts::{AccessLevel, AssetSummary, MediaSignedUrls, Principal, ResourceKind};
use workbench_platform::files::mask_path;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, has_forbidden_query_token};

pub(crate) const SIGNED_MEDIA_TTL: Duration = Duration::from_mins(15);
const DEFAULT_THUMB_DIM: u32 = 384;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedAssetSummary {
    #[serde(flatten)]
    pub summary: AssetSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedMediaUrlsResponse {
    #[serde(flatten)]
    pub urls: MediaSignedUrls,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SignedMediaQuery {
    sig: Option<String>,
    exp: Option<i64>,
    policy: Option<String>,
    pol: Option<String>,
    max_dim: Option<u32>,
}

/// HMAC-signed media endpoints mounted outside Bearer/cookie middleware.
/// Strictly rejects `?token=` query auth and verifies `MediaUrlSigner` signature + policy.
pub fn media_router() -> Router<ApiState> {
    Router::new()
        .route("/api/media/blob/{sha}", get(serve_media_blob))
        .route("/api/media/thumb/{sha}", get(serve_media_thumb))
        .route("/api/media/mask/{sha}", get(serve_media_mask))
        .route("/api/v2/assets/{sha}/bytes", get(serve_media_blob))
        .route("/api/v2/assets/{sha}/thumb", get(serve_media_thumb))
}

pub(crate) fn has_subject_mask(state: &ApiState, sha256: &str) -> bool {
    mask_path(&state.services.data_dir, sha256).is_ok_and(|path| path.is_file())
}

pub(crate) fn sign_asset_summary(
    state: &ApiState,
    principal: &Principal,
    summary: AssetSummary,
) -> ApiResult<SignedAssetSummary> {
    let is_nsfw = summary.nsfw.as_ref().is_some_and(|v| v.is_nsfw);
    let scope = state.services.auth.check_access(
        principal,
        ResourceKind::Asset,
        &summary.sha256,
        AccessLevel::Read,
    )?;
    if !scope.can_read_image_bytes(is_nsfw) {
        return Ok(SignedAssetSummary {
            summary,
            image_url: None,
            thumb_url: None,
            mask_url: None,
        });
    }
    let clean = summary.sha256.to_ascii_lowercase();
    let image_url = state.services.signer.sign_media_path(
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
    let mask_url = if has_subject_mask(state, &clean) {
        Some(state.services.signer.sign_media_path(
            &format!("/api/media/mask/{clean}"),
            &clean,
            scope.media_policy,
            SIGNED_MEDIA_TTL,
        )?)
    } else {
        None
    };
    Ok(SignedAssetSummary {
        summary,
        image_url: Some(image_url),
        thumb_url: Some(thumb_url),
        mask_url,
    })
}

pub(crate) async fn asset_signed_urls(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<SignedMediaUrlsResponse>> {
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
    let mask_url = if has_subject_mask(&state, &clean) {
        Some(state.services.signer.sign_media_path(
            &format!("/api/media/mask/{clean}"),
            &clean,
            scope.media_policy,
            SIGNED_MEDIA_TTL,
        )?)
    } else {
        None
    };
    let expires_at = Utc::now()
        + chrono::Duration::seconds(i64::try_from(SIGNED_MEDIA_TTL.as_secs()).unwrap_or(900));
    Ok(Json(SignedMediaUrlsResponse {
        urls: MediaSignedUrls {
            blob_url,
            thumb_url,
            policy: scope.media_policy,
            expires_at,
        },
        mask_url,
    }))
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

async fn serve_media_mask(
    State(state): State<ApiState>,
    uri: Uri,
    Path(sha): Path<String>,
    Query(query): Query<SignedMediaQuery>,
) -> ApiResult<Response> {
    let claims = verify_signed_media(&state, &uri, &sha, &query)?;
    // Enforce signed MediaPolicy + NSFW gating BEFORE reading or exposing subject mask PNG bytes.
    let _ = state
        .services
        .assets
        .read_bytes_signed(&claims.sha256, claims.media_policy)?;
    let path = mask_path(&state.services.data_dir, &claims.sha256)?;
    if !path.is_file() {
        return Err(ApiResponseError::not_found(format!(
            "subject mask not found for '{}'",
            claims.sha256
        )));
    }
    let bytes = fs::read(&path).map_err(|err| {
        ApiResponseError::new(
            workbench_contracts::ErrorCode::InternalError,
            format!("failed to read subject mask: {err}"),
        )
    })?;
    Ok(binary_media_response(bytes, "image/png"))
}
