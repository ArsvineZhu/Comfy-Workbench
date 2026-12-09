use std::collections::BTreeSet;
use std::path::PathBuf;

use axum::Json;
use axum::extract::{Path, State};
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, BatchTagsPayload, BatchTagsResponse, CalibrateLoraProjectPayload,
    CalibrationOverridePayload, ColorCalibrationWorkspace, DeleteLoraItemsPayload,
    DeleteLoraItemsResponse, ErrorCode, JobKind, JobPayload, JobSnapshot, PlanLoraProjectPayload,
    Principal, ResourceKind, ResourceRef, TagProjectPayload, TagProjectResponse,
    TrainingPlanConfig, VisionAnalyzeRequest, WatermarkScanPayload,
};
use workbench_core::AppServices;
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::EnqueueJobRequest;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

pub(super) async fn delete_items(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(payload): Json<DeleteLoraItemsPayload>,
) -> ApiResult<Json<DeleteLoraItemsResponse>> {
    require_owner(&principal)?;
    let (deleted_count, remaining_count) =
        state
            .services
            .training
            .delete_items(&principal, &name, &payload.sha256s)?;
    Ok(Json(DeleteLoraItemsResponse {
        ok: true,
        deleted_count,
        remaining_count,
    }))
}

pub(super) async fn batch_tags(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(payload): Json<BatchTagsPayload>,
) -> ApiResult<Json<BatchTagsResponse>> {
    require_owner(&principal)?;
    let updated_count = state.services.training.batch_update_user_tags(
        &principal,
        &name,
        &payload.sha256s,
        &payload.add_tags,
        &payload.remove_tags,
    )?;
    Ok(Json(BatchTagsResponse {
        ok: true,
        updated_count,
    }))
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

    let mut cached_hits = 0_usize;
    let mut pending_shas = Vec::new();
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
        pending_shas.push(item.sha256.clone());
    }

    let mut newly_tagged = 0_usize;
    let mut failed = 0_usize;
    let mut cloud_tagged = BTreeSet::new();
    if body.prefer_cloud
        && !pending_shas.is_empty()
        && let Ok(tagged) = state
            .services
            .vision
            .tag_assets_cloud_batch(
                &principal,
                &pending_shas,
                body.raw_threshold,
                CancellationToken::new(),
            )
            .await
    {
        newly_tagged += tagged.len();
        cloud_tagged = tagged;
    }

    let analyze_req = VisionAnalyzeRequest {
        tag: true,
        palette: false,
        use_subject_mask: false,
        character_colors: false,
        watermarks: false,
        prefer_cloud: false,
        raw_threshold: body.raw_threshold,
        color_count: None,
        watermark_threshold: None,
    };

    for sha in pending_shas {
        if cloud_tagged.contains(&sha) {
            continue;
        }
        match state
            .services
            .vision
            .analyze_asset(&principal, &sha, &analyze_req, CancellationToken::new())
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
    payload: Option<Json<PlanLoraProjectPayload>>,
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
        payload: JobPayload::LoraWatermarkScan {
            project_name: clean_proj.to_owned(),
            shas: shas.clone(),
            threshold: body.threshold,
        },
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
    payload: Option<Json<CalibrateLoraProjectPayload>>,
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
    let mut merged = payload.overrides;
    if let Some(target) = payload
        .rel_path
        .as_deref()
        .or(payload.sha256.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let normalized_regime = payload
            .regime
            .as_deref()
            .map(str::trim)
            .filter(|r| !r.is_empty())
            .map(ToOwned::to_owned);
        merged.entry(target.to_owned()).or_insert(normalized_regime);
    }
    if merged.is_empty() {
        return Err(ApiResponseError::bad_request(
            "relPath, sha256, or overrides must be provided",
        ));
    }
    let training = state.services.training.clone();
    let export_dirs = calibration_export_dirs(&state.services);
    let workspace = tokio::task::spawn_blocking(move || {
        training.override_calibration_batch(
            &principal,
            &name,
            &merged,
            payload.strategy.as_deref(),
            payload.cluster_count,
            &export_dirs,
        )
    })
    .await
    .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))??;
    Ok(Json(workspace))
}
