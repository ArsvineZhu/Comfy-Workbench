use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::http::header::CONTENT_TYPE;
use serde::Deserialize;
use serde_json::Value;
use workbench_contracts::{
    AccessLevel, AddMediaToVisionResponse, AgentCapability, MediaPolicy, Principal, ResourceKind,
    SignedAssetSummary, StageOutputPayload, StageOutputResponse, SyncMediaPayload,
    SyncMediaResponse, UploadMediaResponse, VisionImportPayload,
};
use workbench_generation::extract_history_outputs;
use workbench_platform::files::{mask_path, validate_sha256};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};
use crate::routes_generation::resolve_target;
use crate::routes_studio_media::SIGNED_TTL;
use crate::routes_studio_media::helpers::{ext_for_mime, normalize_scope, split_rel_media_path};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UploadMediaQuery {
    instance: Option<String>,
}

async fn stage_output_inner(
    state: &ApiState,
    principal: &Principal,
    payload: StageOutputPayload,
) -> ApiResult<StageOutputResponse> {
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
            principal,
            ResourceKind::Asset,
            valid_sha,
            AccessLevel::Read,
        )?;
        let (bytes, mime) = state.services.assets.read_bytes(principal, valid_sha)?;
        (valid_sha.to_owned(), bytes, mime, scope.media_policy)
    } else {
        require_owner(principal)?;
        let scope = normalize_scope(payload.scope.as_deref().unwrap_or("output"))?;
        let raw_path = payload
            .path
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| ApiResponseError::bad_request("Either sha256 or path is required"))?;
        let (subfolder, filename) = split_rel_media_path(raw_path)?;
        let src = resolve_target(state, principal, payload.instance.as_deref()).await;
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
        state,
        principal,
        payload
            .target_instance
            .as_deref()
            .or(payload.instance.as_deref()),
    )
    .await;
    let ext = ext_for_mime(&mime);
    let filename = format!("wb_{}.{ext}", &sha256[..16.min(sha256.len())]);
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

    Ok(StageOutputResponse {
        ok: true,
        name: uploaded
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&filename)
            .to_owned(),
        subfolder: uploaded
            .get("subfolder")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
        image_type: uploaded
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("input")
            .to_owned(),
        sha256,
        media_url,
        thumb_url,
    })
}

pub(super) async fn stage_output(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<StageOutputPayload>,
) -> ApiResult<Json<StageOutputResponse>> {
    Ok(Json(stage_output_inner(&state, &principal, payload).await?))
}

pub(super) async fn upload_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<UploadMediaQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<UploadMediaResponse>> {
    let is_json = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));

    if is_json {
        let mut payload: StageOutputPayload = serde_json::from_slice(&body)
            .map_err(|err| ApiResponseError::bad_request(format!("Invalid JSON payload: {err}")))?;
        if payload.target_instance.is_none() && payload.instance.is_none() {
            payload.target_instance = query.instance;
        }
        let staged = stage_output_inner(&state, &principal, payload).await?;
        let asset = state
            .services
            .assets
            .get_summary(&principal, &staged.sha256)
            .ok();
        return Ok(Json(UploadMediaResponse {
            ok: staged.ok,
            sha256: staged.sha256,
            asset,
            staged: true,
            name: Some(staged.name),
            subfolder: Some(staged.subfolder),
            image_type: Some(staged.image_type),
            media_url: staged.media_url,
            thumb_url: staged.thumb_url,
        }));
    }

    require_owner(&principal)?;
    if body.is_empty() {
        return Err(ApiResponseError::bad_request("Empty upload payload"));
    }
    let summary = state.services.assets.import_bytes(&body)?;
    let ext = ext_for_mime(&summary.mime_type);
    let filename = format!(
        "wb_{}.{ext}",
        &summary.sha256[..16.min(summary.sha256.len())]
    );
    let target = resolve_target(&state, &principal, query.instance.as_deref()).await;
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

    let name = uploaded
        .as_ref()
        .and_then(|v| v.get("name"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let subfolder = uploaded
        .as_ref()
        .and_then(|v| v.get("subfolder"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let image_type = uploaded
        .as_ref()
        .and_then(|v| v.get("type"))
        .and_then(Value::as_str)
        .map(str::to_owned);

    Ok(Json(UploadMediaResponse {
        ok: true,
        sha256: summary.sha256.clone(),
        asset: Some(summary),
        staged: uploaded.is_some(),
        name,
        subfolder,
        image_type,
        media_url,
        thumb_url,
    }))
}

pub(super) async fn sync_media(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<SyncMediaPayload>>,
) -> ApiResult<Json<SyncMediaResponse>> {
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

    Ok(Json(SyncMediaResponse {
        ok: true,
        synced: synced_shas.len(),
        total: seen,
        sha256s: synced_shas,
    }))
}

pub(super) async fn add_media_to_vision(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<VisionImportPayload>,
) -> ApiResult<Json<AddMediaToVisionResponse>> {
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

    let signed = SignedAssetSummary {
        summary: detail.summary,
        image_url: Some(image_url),
        thumb_url: Some(thumb_url),
        mask_url,
    };
    Ok(Json(AddMediaToVisionResponse { asset: signed }))
}
