use std::collections::HashSet;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::http::header::CONTENT_TYPE;
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, AssetNsfwVerdict, AssetPalette, CharacterColorsExtractPayload,
    CharacterColorsResponse, DetectWatermarksPayload, DetectWatermarksResponse,
    ExtractedCharacterColorsResponse, JobSnapshot, NsfwCheckPayload, NsfwCheckResponse,
    NsfwScanPayload, OkResponse, RecomputePalettePayload, ResourceKind, SetNsfwOverridePayload,
    SignedAssetSummary, VisionAnalysisResult, VisionAnalyzePayload, WatermarkRegionRect,
    WatermarksPayload, WatermarksResponse,
};
use workbench_platform::files::validate_sha256;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceJsonPayload {
    sha256: String,
}

pub(super) async fn list_vision_workspace(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<SignedAssetSummary>>> {
    let items = state.services.assets.list_summaries(&principal, true)?;
    Ok(Json(
        state.services.assets.sign_summaries(&principal, items)?,
    ))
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
        let imported = state
            .services
            .assets
            .import_bytes_async(body.to_vec())
            .await?;
        state
            .services
            .assets
            .add_to_vision_workspace(&imported.sha256)?;
        state
            .services
            .assets
            .get_summary(&principal, &imported.sha256)?
    };
    Ok(Json(
        state.services.assets.sign_summary(&principal, summary)?,
    ))
}

pub(super) async fn remove_vision_workspace(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<OkResponse>> {
    require_owner(&principal)?;
    let _ = state.services.assets.remove_from_vision_workspace(&sha)?;
    Ok(Json(OkResponse { ok: true }))
}

pub(super) async fn get_character_colors(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<CharacterColorsResponse>> {
    let cached = state
        .services
        .vision
        .get_cached_character_colors(&principal, &sha)?;
    let colors: Option<Vec<String>> =
        cached.map(|items| items.into_iter().map(|c| c.hex).collect());
    Ok(Json(CharacterColorsResponse { colors }))
}

pub(super) async fn extract_character_colors(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
    payload: Option<Json<CharacterColorsExtractPayload>>,
) -> ApiResult<Json<ExtractedCharacterColorsResponse>> {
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
    Ok(Json(ExtractedCharacterColorsResponse { colors }))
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
) -> ApiResult<Json<DetectWatermarksResponse>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let candidates = state
        .services
        .vision
        .detect_watermarks(&principal, &sha, body.threshold, CancellationToken::new())
        .await?;
    Ok(Json(DetectWatermarksResponse { candidates }))
}

pub(super) async fn dismiss_watermark_suggestions(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
) -> ApiResult<Json<OkResponse>> {
    state
        .services
        .vision
        .dismiss_watermark_candidates(&principal, &sha)?;
    Ok(Json(OkResponse { ok: true }))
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
    let mut seen = HashSet::with_capacity(payload.shas.len());
    let mut authorized_shas = Vec::with_capacity(payload.shas.len());
    for raw in payload.shas {
        let Ok(valid) = validate_sha256(raw.trim()) else {
            continue;
        };
        if !seen.insert(valid.to_owned()) {
            continue;
        }
        if !principal.is_owner() {
            state.services.auth.check_access(
                &principal,
                ResourceKind::Asset,
                valid,
                AccessLevel::Read,
            )?;
        }
        authorized_shas.push(valid.to_owned());
    }

    let vision = state.services.vision.clone();
    let results =
        tokio::task::spawn_blocking(move || vision.evaluate_fast_nsfw_batch(&authorized_shas))
            .await
            .map_err(|err| {
                workbench_platform::error::DiagnosticError::internal(
                    "vision_nsfw_fast_eval",
                    format!("fast NSFW evaluation task panicked: {err}"),
                )
            })??;

    let needs_deep_scan: Vec<String> = results
        .iter()
        .filter_map(|(sha, verdict)| {
            let authoritative = verdict.as_ref().is_some_and(|v| v.source != "fast_visual");
            (!authoritative).then_some(sha.clone())
        })
        .collect();
    if !needs_deep_scan.is_empty()
        && let Ok(Some(snapshot)) = state
            .services
            .nsfw_queue
            .enqueue_missing_auto(&principal, &needs_deep_scan)
    {
        state.services.spawn_queued_job(&snapshot);
    }

    Ok(Json(NsfwCheckResponse { results }))
}

pub(super) async fn set_nsfw_override(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(sha): Path<String>,
    Json(payload): Json<SetNsfwOverridePayload>,
) -> ApiResult<Json<AssetNsfwVerdict>> {
    require_owner(&principal)?;
    let verdict =
        state
            .services
            .vision
            .set_manual_nsfw_override(&principal, &sha, payload.is_nsfw)?;
    Ok(Json(verdict))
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
    state.services.spawn_queued_job(&snapshot);
    Ok(Json(snapshot))
}
