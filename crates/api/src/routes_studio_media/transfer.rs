use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::http::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use workbench_contracts::{
    AccessLevel, AgentCapability, AssetSummary, MediaPolicy, Principal, ResourceKind,
};
use workbench_generation::extract_history_outputs;
use workbench_platform::files::{mask_path, validate_sha256};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};
use crate::routes_generation::resolve_target;
use crate::routes_studio_media::SIGNED_TTL;
use crate::routes_studio_media::helpers::{normalize_scope, split_rel_media_path};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StageOutputPayload {
    sha256: Option<String>,
    scope: Option<String>,
    path: Option<String>,
    instance: Option<String>,
    target_instance: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SyncMediaPayload {
    instance: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VisionImportPayload {
    sha256: Option<String>,
    scope: Option<String>,
    path: Option<String>,
    instance: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignedVisionAsset {
    #[serde(flatten)]
    summary: AssetSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thumb_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mask_url: Option<String>,
}

pub(super) async fn stage_output(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<StageOutputPayload>,
) -> ApiResult<Json<Value>> {
    if !principal.is_owner() && !principal.has_capability(AgentCapability::RunSubmit) {
        return Err(ApiResponseError::forbidden(
            "Agent lacks RunSubmit capability",
        ));
    }

    let (sha256, bytes, mime, policy) = if let Some(raw_sha) = payload
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let valid_sha = validate_sha256(raw_sha)?;
        let scope = state.services.auth.check_access(
            &principal,
            ResourceKind::Asset,
            valid_sha,
            AccessLevel::Read,
        )?;
        let (bytes, mime) = state.services.assets.read_bytes(&principal, valid_sha)?;
        (valid_sha.to_owned(), bytes, mime, scope.media_policy)
    } else {
        require_owner(&principal)?;
        let scope = normalize_scope(payload.scope.as_deref().unwrap_or("output"))?;
        let raw_path = payload
            .path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ApiResponseError::bad_request("Either sha256 or path is required"))?;
        let (subfolder, filename) = split_rel_media_path(raw_path)?;
        let src = resolve_target(&state, &principal, payload.instance.as_deref()).await;
        let (bytes, mime) = state
            .services
            .generation
            .comfy_client()
            .download_view(&src.url, &filename, &subfolder, scope)
            .await?;
        let imported = state.services.assets.import_bytes(&bytes)?;
        (imported.sha256, bytes, mime, MediaPolicy::IncludeNsfw)
    };

    let target = resolve_target(
        &state,
        &principal,
        payload
            .target_instance
            .as_deref()
            .or(payload.instance.as_deref()),
    )
    .await;
    let filename = format!("wb_{}.png", &sha256[..16.min(sha256.len())]);
    let uploaded = state
        .services
        .generation
        .comfy_client()
        .upload_image(&target.url, &filename, bytes, &mime, "", true)
        .await?;

    let media_url = state.services.signer.sign_media_path(
        &format!("/api/media/blob/{sha256}"),
        &sha256,
        policy,
        SIGNED_TTL,
    )?;
    let thumb_url = state.services.signer.sign_media_path(
        &format!("/api/media/thumb/{sha256}"),
        &sha256,
        policy,
        SIGNED_TTL,
    )?;

    Ok(Json(serde_json::json!({
        "ok": true,
        "name": uploaded.get("name").and_then(Value::as_str).unwrap_or(&filename),
        "subfolder": uploaded.get("subfolder").and_then(Value::as_str).unwrap_or(""),
        "type": uploaded.get("type").and_then(Value::as_str).unwrap_or("input"),
        "sha256": sha256,
        "mediaUrl": media_url,
        "thumbUrl": thumb_url,
    })))
}

pub(super) async fn upload_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let is_json = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));

    if is_json {
        let payload: StageOutputPayload = serde_json::from_slice(&body)
            .map_err(|err| ApiResponseError::bad_request(format!("Invalid JSON payload: {err}")))?;
        return stage_output(State(state), AuthPrincipal(principal), Json(payload)).await;
    }

    require_owner(&principal)?;
    if body.is_empty() {
        return Err(ApiResponseError::bad_request("Empty upload payload"));
    }
    let summary = state.services.assets.import_bytes(&body)?;
    let filename = format!("wb_{}.png", &summary.sha256[..16.min(summary.sha256.len())]);
    let target = resolve_target(&state, &principal, None).await;
    let uploaded = state
        .services
        .generation
        .comfy_client()
        .upload_image(
            &target.url,
            &filename,
            body.to_vec(),
            &summary.mime_type,
            "",
            true,
        )
        .await
        .ok();

    let media_url = state.services.signer.sign_media_path(
        &format!("/api/media/blob/{}", summary.sha256),
        &summary.sha256,
        MediaPolicy::IncludeNsfw,
        SIGNED_TTL,
    )?;
    let thumb_url = state.services.signer.sign_media_path(
        &format!("/api/media/thumb/{}", summary.sha256),
        &summary.sha256,
        MediaPolicy::IncludeNsfw,
        SIGNED_TTL,
    )?;

    Ok(Json(serde_json::json!({
        "ok": true,
        "sha256": summary.sha256,
        "asset": summary,
        "staged": uploaded.is_some(),
        "name": uploaded
            .as_ref()
            .and_then(|v| v.get("name"))
            .and_then(Value::as_str),
        "mediaUrl": media_url,
        "thumbUrl": thumb_url,
    })))
}

pub(super) async fn sync_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<SyncMediaPayload>>,
) -> ApiResult<Json<Value>> {
    if !principal.is_owner() && !principal.has_capability(AgentCapability::RunSubmit) {
        return Err(ApiResponseError::forbidden(
            "Owner or RunSubmit capability required to sync outputs",
        ));
    }
    let req = payload.map(|Json(p)| p).unwrap_or_default();
    let target = resolve_target(&state, &principal, req.instance.as_deref()).await;
    let url = format!("{}/history", target.url.trim_end_matches('/'));
    let resp = state
        .services
        .network
        .loopback()
        .get(&url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|err| ApiResponseError::bad_request(format!("ComfyUI unreachable: {err}")))?;
    let history: Value = resp.json().await.unwrap_or(Value::Null);

    let mut synced_shas = Vec::new();
    let mut seen = 0_usize;
    if let Value::Object(entries) = history {
        for entry in entries.values() {
            for out in extract_history_outputs(entry) {
                seen += 1;
                if let Ok((bytes, _)) = state
                    .services
                    .generation
                    .comfy_client()
                    .download_view(&target.url, &out.filename, &out.subfolder, &out.image_type)
                    .await
                    && let Ok(summary) = state.services.assets.import_bytes(&bytes)
                {
                    synced_shas.push(summary.sha256);
                }
            }
        }
    }

    Ok(Json(serde_json::json!({
        "ok": true,
        "synced": synced_shas.len(),
        "total": seen,
        "sha256s": synced_shas,
    })))
}

pub(super) async fn add_media_to_vision(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<VisionImportPayload>,
) -> ApiResult<Json<Value>> {
    require_owner(&principal)?;
    let sha = if let Some(raw_sha) = payload
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let valid_sha = validate_sha256(raw_sha)?;
        let _ = state
            .services
            .assets
            .get_detail(&Principal::Owner, valid_sha)?;
        valid_sha.to_owned()
    } else if let Some(raw_path) = payload
        .path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let scope = normalize_scope(payload.scope.as_deref().unwrap_or("output"))?;
        let (subfolder, filename) = split_rel_media_path(raw_path)?;
        let target = resolve_target(&state, &principal, payload.instance.as_deref()).await;
        let (bytes, _) = state
            .services
            .generation
            .comfy_client()
            .download_view(&target.url, &filename, &subfolder, scope)
            .await?;
        state.services.assets.import_bytes(&bytes)?.sha256
    } else {
        return Err(ApiResponseError::bad_request(
            "Either sha256 or path is required",
        ));
    };

    state.services.assets.add_to_vision_workspace(&sha)?;
    let detail = state.services.assets.get_detail(&Principal::Owner, &sha)?;
    let image_url = state.services.signer.sign_media_path(
        &format!("/api/media/blob/{sha}"),
        &sha,
        MediaPolicy::IncludeNsfw,
        SIGNED_TTL,
    )?;
    let thumb_url = state.services.signer.sign_media_path(
        &format!("/api/media/thumb/{sha}"),
        &sha,
        MediaPolicy::IncludeNsfw,
        SIGNED_TTL,
    )?;
    let mask_url = if mask_path(&state.services.data_dir, &sha).is_ok_and(|p| p.is_file()) {
        Some(state.services.signer.sign_media_path(
            &format!("/api/media/mask/{sha}"),
            &sha,
            MediaPolicy::IncludeNsfw,
            SIGNED_TTL,
        )?)
    } else {
        None
    };

    let signed = SignedVisionAsset {
        summary: detail.summary,
        image_url: Some(image_url),
        thumb_url: Some(thumb_url),
        mask_url,
    };
    Ok(Json(serde_json::json!({ "asset": signed })))
}
