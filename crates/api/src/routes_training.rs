use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::routing::{get, post, put};
use serde::Deserialize;
use workbench_contracts::{
    DatasetAuditSummary, JobSnapshot, LoraPreset, LoraProjectDetail, LoraProjectSummary,
    PredictionType, WatermarkRegionRect,
};
use workbench_training::{
    ColabTrainRequest, ColabTrainingRunner, CreateProjectRequest, LoraProjectConfig,
    PrepareSummary, UpsertItemRequest,
};

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal};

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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrainPayload {
    session: Option<String>,
    gpu: Option<String>,
    preset: Option<LoraPreset>,
    #[serde(default)]
    resume: bool,
    target_steps: Option<u32>,
    #[serde(default)]
    auto_deploy: bool,
    drive_root: Option<String>,
    lora_root: Option<String>,
    #[serde(default)]
    allow_untagged: bool,
}

fn default_group() -> String {
    "default".to_owned()
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route(
            "/api/lora/projects",
            get(list_projects).post(create_project),
        )
        .route("/api/lora/projects/{name}", get(get_project))
        .route(
            "/api/lora/projects/{name}/items/{sha}",
            put(upsert_project_item),
        )
        .route("/api/lora/projects/{name}/audit", post(audit_project))
        .route("/api/lora/projects/{name}/prepare", post(prepare_project))
        .route("/api/lora/projects/{name}/train", post(enqueue_train))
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

async fn get_project(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
) -> ApiResult<Json<LoraProjectDetail>> {
    Ok(Json(
        state
            .services
            .training
            .get_project_detail(&principal, &name, false)?,
    ))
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

async fn enqueue_train(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let gpu = body
        .gpu
        .or_else(|| state.services.local_overrides.colab.gpu.clone())
        .unwrap_or_else(|| state.services.manifest.colab_defaults.gpu.clone());
    let runner = ColabTrainingRunner::new(
        state.services.training.clone(),
        state.services.jobs.clone(),
        state.services.compute.colab_ops(),
        state.services.data_dir.join("lora_staging"),
    );
    let snap = runner.enqueue_train_job(
        &principal,
        &ColabTrainRequest {
            project_name: name,
            session: body.session,
            gpu,
            preset: body.preset,
            resume: body.resume,
            target_steps: body.target_steps,
            auto_deploy: body.auto_deploy,
            drive_root: body.drive_root,
            lora_root: body.lora_root,
            allow_untagged: body.allow_untagged,
        },
    )?;
    Ok(Json(snap))
}
