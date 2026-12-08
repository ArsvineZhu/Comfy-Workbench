use std::collections::BTreeMap;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::http::header::CONTENT_TYPE;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, AssetNsfwVerdict, AssetPalette, JobSnapshot, ResourceKind, VisionAnalysisResult,
    VisionAnalyzeRequest, WatermarkCandidateDto, WatermarkRegionRect,
};
use workbench_platform::files::validate_sha256;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

use super::media::{SignedAssetSummary, sign_asset_summary};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct VisionAnalyzePayload {
    sha256: String,
    #[serde(flatten)]
    request: VisionAnalyzeRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecomputePalettePayload {
    sha256: String,
    #[serde(default = "default_true")]
    use_subject_mask: bool,
    threshold: Option<f64>,
    color_count: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WatermarksPayload {
    regions: Vec<WatermarkRegionRect>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CharacterColorsExtractPayload {
    #[serde(default)]
    reuse_cached: bool,
    max_colors: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DetectWatermarksPayload {
    threshold: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkspaceJsonPayload {
    sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NsfwScanPayload {
    sha256s: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NsfwCheckItem {
    id: Option<String>,
    sha256: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NsfwCheckPayload {
    #[serde(default)]
    shas: Vec<String>,
    #[serde(default)]
    items: Vec<NsfwCheckItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WatermarksResponse {
    mask_rects: Vec<WatermarkRegionRect>,
    candidates: Vec<WatermarkCandidateDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NsfwCheckResponse {
    results: BTreeMap<String, Option<AssetNsfwVerdict>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    enqueued_job_id: Option<String>,
}

const fn default_true() -> bool {
    true
}

pub(super) async fn list_vision_workspace(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<SignedAssetSummary>>> {
    let items = state.services.assets.list_summaries(&principal, true)?;
    let signed = items
        .into_iter()
        .map(|summary| sign_asset_summary(&state, &principal, summary))
        .collect::<ApiResult<Vec<_>>>()?;
    Ok(Json(signed))
}

pub(super) async fn add_vision_workspace(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<SignedAssetSummary>> {
    require_owner(&principal)?;
    if body.is_empty() {
        return Err(ApiResponseError::bad_request("empty workspace payload"));
    }
    let is_json = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"))
        || body.first() == Some(&b'{');

    let summary = if is_json {
        let parsed: WorkspaceJsonPayload = serde_json::from_slice(&body)
            .map_err(|err| ApiResponseError::bad_request(format!("invalid JSON payload: {err}")))?;
        state
            .services
            .assets
            .add_to_vision_workspace(&parsed.sha256)?;
        state
            .services
            .assets
            .get_summary(&principal, &parsed.sha256)?
    } else {
        let imported = state.services.assets.import_bytes(&body)?;
        state
            .services
            .assets
            .add_to_vision_workspace(&imported.sha256)?;
        state
            .services
            .assets
            .get_summary(&principal, &imported.sha256)?
    };
    Ok(Json(sign_asset_summary(&state, &principal, summary)?))
}

pub(super) async fn remove_vision_workspace(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<Value>> {
    require_owner(&principal)?;
    let _ = state.services.assets.remove_from_vision_workspace(&sha)?;
    Ok(Json(json!({ "ok": true })))
}

pub(super) async fn get_character_colors(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<Value>> {
    let cached = state
        .services
        .vision
        .get_cached_character_colors(&principal, &sha)?;
    let colors: Option<Vec<String>> =
        cached.map(|items| items.into_iter().map(|c| c.hex).collect());
    Ok(Json(json!({ "colors": colors })))
}

pub(super) async fn extract_character_colors(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
    payload: Option<Json<CharacterColorsExtractPayload>>,
) -> ApiResult<Json<Value>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let extracted = state
        .services
        .vision
        .extract_character_colors(
            &principal,
            &sha,
            body.reuse_cached,
            body.max_colors,
            CancellationToken::new(),
        )
        .await?;
    let colors: Vec<String> = extracted.into_iter().map(|c| c.hex).collect();
    Ok(Json(json!({ "colors": colors })))
}

pub(super) async fn get_watermarks(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<WatermarksResponse>> {
    let (mask_rects, candidates) = state.services.vision.get_watermarks(&principal, &sha)?;
    Ok(Json(WatermarksResponse {
        mask_rects,
        candidates,
    }))
}

pub(super) async fn detect_watermarks(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
    payload: Option<Json<DetectWatermarksPayload>>,
) -> ApiResult<Json<Value>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let candidates = state
        .services
        .vision
        .detect_watermarks(&principal, &sha, body.threshold, CancellationToken::new())
        .await?;
    Ok(Json(json!({ "candidates": candidates })))
}

pub(super) async fn dismiss_watermark_suggestions(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<Value>> {
    state
        .services
        .vision
        .dismiss_watermark_candidates(&principal, &sha)?;
    Ok(Json(json!({ "ok": true })))
}

pub(super) async fn update_watermarks(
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

pub(super) async fn vision_analyze(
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

pub(super) async fn recompute_palette(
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

pub(super) async fn nsfw_check(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<NsfwCheckPayload>,
) -> ApiResult<Json<NsfwCheckResponse>> {
    let mut ordered_shas: Vec<String> = Vec::new();
    let mut requested_ids: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for raw in payload.shas {
        let Ok(valid) = validate_sha256(raw.trim()) else {
            continue;
        };
        let sha = valid.to_owned();
        requested_ids.entry(sha.clone()).or_insert_with(|| {
            ordered_shas.push(sha);
            Vec::new()
        });
    }
    for item in payload.items {
        let Some(raw_sha) = item.sha256.as_deref() else {
            continue;
        };
        let Ok(valid) = validate_sha256(raw_sha.trim()) else {
            continue;
        };
        let sha = valid.to_owned();
        let ids = requested_ids.entry(sha.clone()).or_insert_with(|| {
            ordered_shas.push(sha);
            Vec::new()
        });
        if let Some(req_id) = item.id.as_deref().map(str::trim).filter(|s| !s.is_empty())
            && !ids.iter().any(|existing| existing == req_id)
        {
            ids.push(req_id.to_owned());
        }
    }

    let mut results: BTreeMap<String, Option<AssetNsfwVerdict>> = BTreeMap::new();
    let mut missing_known: Vec<String> = Vec::new();
    for valid in ordered_shas {
        if !principal.is_owner() {
            state.services.auth.check_access(
                &principal,
                ResourceKind::Asset,
                &valid,
                AccessLevel::Read,
            )?;
        }
        let verdict = state.services.vision.resolve_cached_or_tag_nsfw(&valid)?;
        if verdict.is_none()
            && principal.is_owner()
            && state
                .services
                .assets
                .get_summary(&principal, &valid)
                .is_ok()
        {
            missing_known.push(valid.clone());
        }
        if let Some(ids) = requested_ids.remove(&valid) {
            for req_id in ids {
                results.insert(req_id, verdict.clone());
            }
        }
        results.insert(valid, verdict);
    }

    let enqueued_job_id = if !missing_known.is_empty() && principal.is_owner() {
        let snap = state
            .services
            .nsfw_queue
            .enqueue_scan(&principal, &missing_known)?;
        let queue = state.services.nsfw_queue.clone();
        let job_id = snap.id.clone();
        tokio::spawn(async move {
            let _ = queue.run_scan_job(&job_id, &missing_known).await;
        });
        Some(snap.id.0)
    } else {
        None
    };

    Ok(Json(NsfwCheckResponse {
        results,
        enqueued_job_id,
    }))
}

pub(super) async fn enqueue_nsfw_scan(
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
