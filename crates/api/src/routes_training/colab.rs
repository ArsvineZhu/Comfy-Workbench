use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Deserialize;
use serde_json::json;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{JobKind, JobSnapshot, LoraPreset};
use workbench_training::{
    ColabReadinessReport, ColabStageKind, ColabTrainRequest, ColabTrainingRunner,
};

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrainPayload {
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
    checkpoint_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReadinessQuery {
    session: Option<String>,
    drive_root: Option<String>,
    lora_root: Option<String>,
}

fn make_runner(state: &ApiState) -> ColabTrainingRunner {
    ColabTrainingRunner::new(
        state.services.training.clone(),
        state.services.jobs.clone(),
        state.services.compute.colab_ops(),
        state.services.data_dir.join("lora_staging"),
    )
}

fn build_train_request(state: &ApiState, name: String, body: TrainPayload) -> ColabTrainRequest {
    let gpu = body
        .gpu
        .or_else(|| state.services.local_overrides.colab.gpu.clone())
        .unwrap_or_else(|| state.services.manifest.colab_defaults.gpu.clone());
    ColabTrainRequest {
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
        checkpoint_name: body.checkpoint_name,
    }
}

pub(super) async fn enqueue_train(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let req = build_train_request(&state, name, body);
    let runner = make_runner(&state);
    let snap = runner.enqueue_train_job(&principal, &req)?;
    if snap.status == workbench_contracts::JobStatus::Queued {
        let job_id = snap.id.clone();
        tokio::spawn(async move {
            let _ = runner.execute_train_job(&job_id, &req).await;
        });
    }
    Ok(Json(snap))
}

pub(super) async fn colab_readiness(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Query(query): Query<ReadinessQuery>,
) -> ApiResult<Json<ColabReadinessReport>> {
    let runner = make_runner(&state);
    let (report_res, compute_res) = tokio::join!(
        runner.check_readiness(
            &principal,
            &name,
            query.session.as_deref(),
            query.drive_root.as_deref(),
            query.lora_root.as_deref(),
            CancellationToken::new(),
        ),
        state.services.compute.status(&principal),
    );
    let mut report = report_res?;
    if let Ok(summary) = compute_res {
        report.authenticated = summary.colab_auth.authenticated;
    }
    Ok(Json(report))
}

fn enqueue_colab_stage(
    state: &ApiState,
    principal: &workbench_contracts::Principal,
    name: &str,
    body: TrainPayload,
    stage_kind: ColabStageKind,
    kind: JobKind,
    label_prefix: &str,
) -> ApiResult<Json<JobSnapshot>> {
    let req = build_train_request(state, name.to_owned(), body);
    let runner = make_runner(state);
    let snap = runner.enqueue_stage_job(
        principal,
        name,
        kind,
        format!("{label_prefix}: {}", name.trim()),
        json!({ "stage": stage_kind, "request": req }),
    )?;
    if principal.is_owner() {
        let job_id = snap.id.clone();
        tokio::spawn(async move {
            let _ = runner.execute_stage_job(&job_id, stage_kind, &req).await;
        });
    }
    Ok(Json(snap))
}

pub(super) async fn colab_push(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    enqueue_colab_stage(
        &state,
        &principal,
        &name,
        body,
        ColabStageKind::Push,
        JobKind::ColabSync,
        "Colab LoRA push",
    )
}

pub(super) async fn colab_setup(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    enqueue_colab_stage(
        &state,
        &principal,
        &name,
        body,
        ColabStageKind::Setup,
        JobKind::ColabSync,
        "Colab LoRA setup",
    )
}

pub(super) async fn colab_deploy(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    enqueue_colab_stage(
        &state,
        &principal,
        &name,
        body,
        ColabStageKind::Deploy,
        JobKind::ColabSync,
        "Colab LoRA deploy",
    )
}

pub(super) async fn colab_attach(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<TrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    enqueue_colab_stage(
        &state,
        &principal,
        &name,
        body,
        ColabStageKind::Attach,
        JobKind::ColabAttachTrain,
        "Colab LoRA attach",
    )
}
