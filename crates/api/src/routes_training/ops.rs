use std::path::PathBuf;

use axum::Json;
use axum::extract::{Path, State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, ColorCalibrationWorkspace, ErrorCode, JobKind, JobSnapshot, LoraPreset, Principal,
    ResourceKind, ResourceRef, TrainingPlanConfig, VisionAnalyzeRequest,
};
use workbench_core::AppServices;
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::EnqueueJobRequest;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteItemsPayload {
    sha256s: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BatchTagsPayload {
    sha256s: Vec<String>,
    #[serde(default)]
    add_tags: Vec<String>,
    #[serde(default)]
    remove_tags: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TagProjectPayload {
    #[serde(default)]
    force: bool,
    #[serde(default)]
    prefer_cloud: bool,
    raw_threshold: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TagProjectResponse {
    newly_tagged: usize,
    cached_hits: usize,
    failed: usize,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlanPayload {
    preset: Option<LoraPreset>,
    target_steps: Option<u32>,
    vram_gb: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WatermarkScanPayload {
    threshold: Option<f64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CalibratePayload {
    profile_name: Option<String>,
    strategy: Option<String>,
    cluster_count: Option<u32>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    recompute: bool,
    #[serde(default)]
    reset_overrides: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CalibrationOverridePayload {
    rel_path: String,
    regime: Option<String>,
    strategy: Option<String>,
    cluster_count: Option<u32>,
}

pub(super) async fn delete_items(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(payload): Json<DeleteItemsPayload>,
) -> ApiResult<Json<Value>> {
    require_owner(&principal)?;
    let (deleted_count, remaining_count) =
        state
            .services
            .training
            .delete_items(&principal, &name, &payload.sha256s)?;
    Ok(Json(json!({
        "ok": true,
        "deletedCount": deleted_count,
        "remainingCount": remaining_count,
    })))
}

pub(super) async fn batch_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(payload): Json<BatchTagsPayload>,
) -> ApiResult<Json<Value>> {
    require_owner(&principal)?;
    let updated_count = state.services.training.batch_update_user_tags(
        &principal,
        &name,
        &payload.sha256s,
        &payload.add_tags,
        &payload.remove_tags,
    )?;
    Ok(Json(json!({ "ok": true, "updatedCount": updated_count })))
}

pub(super) async fn tag_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TagProjectPayload>>,
) -> ApiResult<Json<TagProjectResponse>> {
    require_owner(&principal)?;
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let detail = state
        .services
        .training
        .get_project_detail(&principal, &name, false)?;

    let mut newly_tagged = 0_usize;
    let mut cached_hits = 0_usize;
    let mut failed = 0_usize;
    let analyze_req = VisionAnalyzeRequest {
        tag: true,
        palette: false,
        use_subject_mask: false,
        character_colors: false,
        watermarks: false,
        prefer_cloud: body.prefer_cloud,
        raw_threshold: body.raw_threshold,
        color_count: None,
        watermark_threshold: None,
    };

    for item in &detail.items {
        if item.excluded {
            continue;
        }
        let has_existing = state
            .services
            .vision
            .effective_tags(&principal, &item.sha256)
            .is_ok_and(|eff| !eff.tags.is_empty());
        if has_existing && !body.force {
            cached_hits += 1;
            continue;
        }
        match state
            .services
            .vision
            .analyze_asset(
                &principal,
                &item.sha256,
                &analyze_req,
                CancellationToken::new(),
            )
            .await
        {
            Ok(_) => newly_tagged += 1,
            Err(_) => failed += 1,
        }
    }

    Ok(Json(TagProjectResponse {
        newly_tagged,
        cached_hits,
        failed,
    }))
}

pub(super) async fn plan_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<PlanPayload>>,
) -> ApiResult<Json<TrainingPlanConfig>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let gpu_vram_mib = body
        .vram_gb
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|gb| (gb * 1024.0).round() as u32);
    let out_dir = state
        .services
        .data_dir
        .join("lora_staging")
        .join(name.trim())
        .join("plan_preview");
    let (plan, _) = state.services.training.build_training_plan_with_overrides(
        &principal,
        &name,
        body.preset,
        body.target_steps,
        gpu_vram_mib,
        &out_dir,
    )?;
    Ok(Json(plan))
}

pub(super) async fn watermark_scan(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<WatermarkScanPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let clean_proj = validate_safe_slug(name.trim())?;
    let _scope = state.services.auth.check_access(
        &principal,
        ResourceKind::LoraProject,
        clean_proj,
        AccessLevel::Run,
    )?;
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let detail =
        state
            .services
            .training
            .get_project_detail(&Principal::Owner, clean_proj, false)?;
    let shas: Vec<String> = detail
        .items
        .into_iter()
        .filter(|i| !i.excluded)
        .map(|i| i.sha256)
        .collect();

    let snap = state.services.jobs.enqueue(EnqueueJobRequest {
        kind: JobKind::LoraWatermarkScan,
        label: format!("LoRA watermark scan: {clean_proj}"),
        origin_principal_id: principal.id().to_owned(),
        resource_ref: Some(ResourceRef {
            kind: ResourceKind::LoraProject,
            id: clean_proj.to_owned(),
        }),
        payload: json!({
            "projectName": clean_proj,
            "count": shas.len(),
            "shas": shas,
            "threshold": body.threshold,
        }),
        requires_approval: !principal.is_owner(),
    })?;

    if principal.is_owner() {
        crate::job_dispatch::spawn_watermark_scan(
            state.services.clone(),
            snap.id.clone(),
            shas,
            body.threshold,
        );
    }

    Ok(Json(snap))
}

fn calibration_export_dirs(services: &AppServices) -> Vec<PathBuf> {
    let mut dirs = vec![services.data_dir.join("color_profiles")];
    if let Some(root) = services.repo_root.as_ref() {
        let prompt_ide_dir = root
            .join("custom_nodes")
            .join("ComfyUI-Prompt-IDE")
            .join("prompt_ide");
        if prompt_ide_dir.is_dir() {
            dirs.push(prompt_ide_dir.join("color_profiles"));
        }
    }
    dirs
}

pub(super) async fn calibrate_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<CalibratePayload>>,
) -> ApiResult<Json<ColorCalibrationWorkspace>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let recompute_requested = body.force
        || body.recompute
        || body.reset_overrides
        || body.profile_name.is_some()
        || body.strategy.is_some()
        || body.cluster_count.is_some();
    if !recompute_requested
        && let Some(saved) = state
            .services
            .training
            .load_calibration_workspace(&principal, &name)?
    {
        return Ok(Json(saved));
    }
    let training = state.services.training.clone();
    let export_dirs = calibration_export_dirs(&state.services);
    let force = body.force;
    let workspace = tokio::task::spawn_blocking(move || {
        training.calibrate_project(
            &principal,
            &name,
            body.profile_name.as_deref(),
            body.strategy.as_deref(),
            body.cluster_count,
            force,
            body.reset_overrides,
            &export_dirs,
        )
    })
    .await
    .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))??;
    Ok(Json(workspace))
}

pub(super) async fn override_calibration(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(payload): Json<CalibrationOverridePayload>,
) -> ApiResult<Json<ColorCalibrationWorkspace>> {
    require_owner(&principal)?;
    let training = state.services.training.clone();
    let export_dirs = calibration_export_dirs(&state.services);
    let workspace = tokio::task::spawn_blocking(move || {
        training.override_calibration_item(
            &principal,
            &name,
            &payload.rel_path,
            payload.regime.as_deref(),
            payload.strategy.as_deref(),
            payload.cluster_count,
            &export_dirs,
        )
    })
    .await
    .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))??;
    Ok(Json(workspace))
}
