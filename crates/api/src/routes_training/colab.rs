use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabTrainPayload, JobKind, JobPayload, JobSnapshot, JobStatus, Principal,
};
use workbench_training::{ColabReadinessReport, ColabStageKind};

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReadinessQuery {
    session: Option<String>,
    drive_root: Option<String>,
    lora_root: Option<String>,
}

fn enqueue_train_inner(
    state: &ApiState,
    principal: &Principal,
    name: String,
    body: ColabTrainPayload,
) -> ApiResult<Json<JobSnapshot>> {
    let req = workbench_training::build_colab_train_request(
        name,
        body,
        &state.services.local_overrides,
        &state.services.manifest,
    );
    let snap = state
        .services
        .training_runner
        .enqueue_train_job(principal, &req)?;
    if snap.status == JobStatus::Queued {
        state.services.spawn_colab_train(snap.id.clone(), req);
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
    let drive_root = workbench_training::resolve_colab_drive_root(
        query.drive_root,
        &state.services.local_overrides,
        &state.services.manifest,
    );
    let lora_root = query
        .lora_root
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| workbench_training::remote_scripts::default_lora_root(&drive_root));
    let (report_res, preflight) = tokio::join!(
        state.services.training_runner.check_readiness(
            &principal,
            &name,
            query.session.as_deref(),
            Some(drive_root.as_str()),
            Some(lora_root.as_str()),
            CancellationToken::new(),
        ),
        state
            .services
            .compute
            .build_preflight(&principal, &state.services.data_dir),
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
    let req = workbench_training::build_colab_train_request(
        name.to_owned(),
        body,
        &state.services.local_overrides,
        &state.services.manifest,
    );
    let snap = state.services.training_runner.enqueue_stage_job(
        principal,
        name,
        kind,
        format!("{label_prefix}: {}", name.trim()),
        JobPayload::ColabStage {
            stage: stage_kind,
            request: req.clone(),
        },
    )?;
    if snap.status == JobStatus::Queued {
        state
            .services
            .spawn_colab_stage(snap.id.clone(), stage_kind, req);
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
