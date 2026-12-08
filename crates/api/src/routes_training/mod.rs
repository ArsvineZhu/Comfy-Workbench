mod colab;
mod ops;

use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::routing::{get, post, put};
use serde::{Deserialize, Serialize};
use workbench_contracts::{
    AccessLevel, AgentCapability, DatasetAuditSummary, LoraPreset, LoraProjectDetail,
    LoraProjectSummary, PredictionType, Principal, ResourceKind, WatermarkRegionRect,
};
use workbench_training::{
    CreateProjectRequest, LoraProjectConfig, PatchProjectRequest, PrepareSummary, UpsertItemRequest,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

const SIGNED_MEDIA_TTL: Duration = Duration::from_mins(15);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoraBaseModelEntry {
    id: String,
    filename: String,
    group: String,
    prediction_type: PredictionType,
    size_hint: String,
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProjectPayload {
    name: String,
    preset: LoraPreset,
    base_model: String,
    prediction_type: Option<PredictionType>,
    #[serde(default)]
    trigger_word: String,
    #[serde(default)]
    config: LoraProjectConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertProjectItemPayload {
    #[serde(default = "default_group")]
    group_folder: String,
    caption_override: Option<String>,
    #[serde(default)]
    excluded: bool,
    mask_rects: Option<Vec<WatermarkRegionRect>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreparePayload {
    #[serde(default)]
    allow_untagged: bool,
}

fn default_group() -> String {
    "default".to_owned()
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/lora/base-models", get(list_base_models))
        .route(
            "/api/lora/projects",
            get(list_projects).post(create_project),
        )
        .route(
            "/api/lora/projects/{name}",
            get(get_project).patch(patch_project),
        )
        .route(
            "/api/lora/projects/{name}/items/{sha}",
            put(upsert_project_item),
        )
        .route(
            "/api/lora/projects/{name}/delete-items",
            post(ops::delete_items),
        )
        .route(
            "/api/lora/projects/{name}/batch-tags",
            post(ops::batch_tags),
        )
        .route("/api/lora/projects/{name}/tag", post(ops::tag_project))
        .route("/api/lora/projects/{name}/audit", post(audit_project))
        .route("/api/lora/projects/{name}/prepare", post(prepare_project))
        .route("/api/lora/projects/{name}/plan", post(ops::plan_project))
        .route(
            "/api/lora/projects/{name}/train",
            post(colab::enqueue_train),
        )
        .route(
            "/api/lora/projects/{name}/watermark-scan",
            post(ops::watermark_scan),
        )
        .route(
            "/api/lora/projects/{name}/calibration",
            post(ops::calibrate_project),
        )
        .route(
            "/api/lora/projects/{name}/calibration/override",
            post(ops::override_calibration),
        )
        .route(
            "/api/lora/projects/{name}/colab/readiness",
            get(colab::colab_readiness),
        )
        .route(
            "/api/lora/projects/{name}/colab/push",
            post(colab::colab_push),
        )
        .route(
            "/api/lora/projects/{name}/colab/setup",
            post(colab::colab_setup),
        )
        .route(
            "/api/lora/projects/{name}/colab/train",
            post(colab::enqueue_train),
        )
        .route(
            "/api/lora/projects/{name}/colab/deploy",
            post(colab::colab_deploy),
        )
        .route(
            "/api/lora/projects/{name}/colab/auto-train",
            post(colab::enqueue_train),
        )
        .route(
            "/api/lora/projects/{name}/colab/attach",
            post(colab::colab_attach),
        )
}

fn format_size_hint(bytes: u64) -> String {
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MIB: f64 = 1024.0 * 1024.0;
    if bytes as f64 >= GIB {
        format!("{:.2} GiB", (bytes as f64) / GIB)
    } else {
        format!("{:.1} MiB", (bytes as f64) / MIB)
    }
}

fn infer_prediction_type(id: &str, filename: &str) -> PredictionType {
    let lower = format!("{id} {filename}").to_ascii_lowercase();
    if lower.contains("vpred") || lower.contains("v-pred") || lower.contains("v_pred") {
        PredictionType::Vpred
    } else {
        PredictionType::Eps
    }
}

async fn list_base_models(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<LoraBaseModelEntry>>> {
    if !principal.is_owner()
        && !principal.has_capability(AgentCapability::MetaRead)
        && !principal.has_capability(AgentCapability::LoraRead)
    {
        return Err(ApiResponseError::forbidden(
            "Agent lacks MetaRead or LoraRead capability",
        ));
    }
    let models = state
        .services
        .manifest
        .models
        .iter()
        .filter(|m| {
            let dest = m.dest.trim().trim_end_matches('/').to_ascii_lowercase();
            dest == "checkpoints" || dest.ends_with("/checkpoints")
        })
        .map(|m| LoraBaseModelEntry {
            id: m.id.clone(),
            filename: m.save_as.clone(),
            group: m.group.clone(),
            prediction_type: infer_prediction_type(&m.id, &m.save_as),
            size_hint: format_size_hint(m.bytes),
            url: m.url.clone(),
        })
        .collect();
    Ok(Json(models))
}

async fn list_projects(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<LoraProjectSummary>>> {
    Ok(Json(state.services.training.list_projects(&principal)?))
}

async fn create_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(payload): Json<CreateProjectPayload>,
) -> ApiResult<Json<LoraProjectSummary>> {
    let summary = state.services.training.create_project(
        &principal,
        &CreateProjectRequest {
            name: payload.name,
            preset: payload.preset,
            base_model: payload.base_model,
            prediction_type: payload.prediction_type.unwrap_or(PredictionType::Vpred),
            trigger_word: payload.trigger_word,
            config: payload.config,
        },
    )?;
    Ok(Json(summary))
}

fn sign_project_detail_urls(
    state: &ApiState,
    principal: &Principal,
    name: &str,
    mut detail: LoraProjectDetail,
) -> ApiResult<LoraProjectDetail> {
    let scope = state.services.auth.check_access(
        principal,
        ResourceKind::LoraProject,
        name.trim(),
        AccessLevel::Read,
    )?;
    for item in &mut detail.items {
        if item.redacted {
            item.media_url = None;
            item.thumb_url = None;
            continue;
        }
        let clean = item.sha256.to_ascii_lowercase();
        item.media_url = Some(state.services.signer.sign_media_path(
            &format!("/api/media/blob/{clean}"),
            &clean,
            scope.media_policy,
            SIGNED_MEDIA_TTL,
        )?);
        item.thumb_url = Some(state.services.signer.sign_media_path(
            &format!("/api/media/thumb/{clean}"),
            &clean,
            scope.media_policy,
            SIGNED_MEDIA_TTL,
        )?);
    }
    Ok(detail)
}

async fn get_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
) -> ApiResult<Json<LoraProjectDetail>> {
    let detail = state
        .services
        .training
        .get_project_detail(&principal, &name, false)?;
    Ok(Json(sign_project_detail_urls(
        &state, &principal, &name, detail,
    )?))
}

async fn patch_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Json(payload): Json<PatchProjectRequest>,
) -> ApiResult<Json<LoraProjectDetail>> {
    require_owner(&principal)?;
    let detail = state
        .services
        .training
        .patch_project_config(&principal, &name, &payload)?;
    Ok(Json(sign_project_detail_urls(
        &state, &principal, &name, detail,
    )?))
}

async fn upsert_project_item(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((name, sha)): Path<(String, String)>,
    Json(payload): Json<UpsertProjectItemPayload>,
) -> ApiResult<Json<serde_json::Value>> {
    state.services.training.upsert_item(
        &principal,
        &name,
        &UpsertItemRequest {
            sha256: sha.clone(),
            group_folder: payload.group_folder,
            caption_override: payload.caption_override,
            excluded: payload.excluded,
            mask_rects: payload.mask_rects.unwrap_or_default(),
        },
    )?;
    Ok(Json(serde_json::json!({
        "updated": true,
        "project": name,
        "sha256": sha,
    })))
}

async fn audit_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
) -> ApiResult<Json<DatasetAuditSummary>> {
    let (summary, _) = state.services.training.audit_project(&principal, &name)?;
    Ok(Json(summary))
}

async fn prepare_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<PreparePayload>>,
) -> ApiResult<Json<PrepareSummary>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let staging = state
        .services
        .data_dir
        .join("lora_staging")
        .join(name.trim());
    let summary = state.services.training.prepare_project(
        &principal,
        &name,
        &staging,
        body.allow_untagged,
    )?;
    Ok(Json(summary))
}
