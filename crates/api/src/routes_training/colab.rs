use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabTrainPayload, JobKind, JobPayload, JobSnapshot, JobStatus, Principal,
};
use workbench_training::{
    ColabReadinessReport, ColabStageKind, ColabTrainRequest, ColabTrainingRunner,
};

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal};
use crate::routes_compute_ops::build_compute_preflight;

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

fn build_train_request(
    state: &ApiState,
    name: String,
    body: ColabTrainPayload,
) -> ColabTrainRequest {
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

fn enqueue_train_inner(
    state: &ApiState,
    principal: &Principal,
    name: String,
    body: ColabTrainPayload,
) -> ApiResult<Json<JobSnapshot>> {
    let req = build_train_request(state, name, body);
    let runner = make_runner(state);
    let snap = runner.enqueue_train_job(principal, &req)?;
    if snap.status == JobStatus::Queued {
        let job_id = snap.id.clone();
        tokio::spawn(async move {
            let _ = runner.execute_train_job(&job_id, &req).await;
        });
    }
    Ok(Json(snap))
}

pub(super) async fn enqueue_train(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<ColabTrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    enqueue_train_inner(&state, &principal, name, body)
}

pub(super) async fn enqueue_auto_train(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    payload: Option<Json<ColabTrainPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let mut body = payload.map(|Json(p)| p).unwrap_or_default();
    body.auto_deploy = true;
    enqueue_train_inner(&state, &principal, name, body)
}

pub(super) async fn colab_readiness(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(name): Path<String>,
    Query(query): Query<ReadinessQuery>,
) -> ApiResult<Json<ColabReadinessReport>> {
    let runner = make_runner(&state);
    let (report_res, preflight) = tokio::join!(
        runner.check_readiness(
            &principal,
            &name,
            query.session.as_deref(),
            query.drive_root.as_deref(),
            query.lora_root.as_deref(),
            CancellationToken::new(),
        ),
        build_compute_preflight(&state, &principal),
    );
    let mut report = report_res?;
    report.authenticated = preflight.google_auth.authenticated || report.authenticated;
    report.preflight = preflight;
    Ok(Json(report))
}

fn enqueue_colab_stage(
    state: &ApiState,
    principal: &Principal,
    name: &str,
    body: ColabTrainPayload,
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
        JobPayload::ColabStage {
            stage: stage_kind,
            request: req.clone(),
        },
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
    payload: Option<Json<ColabTrainPayload>>,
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
    payload: Option<Json<ColabTrainPayload>>,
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
    payload: Option<Json<ColabTrainPayload>>,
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
    payload: Option<Json<ColabTrainPayload>>,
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
