use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use serde::Deserialize;
use workbench_contracts::{
    JobApprovePayload, JobId, JobInputPayload, JobLogEntry, JobSnapshot, PromptReplyParams,
};

use crate::error::ApiResult;
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListJobsQuery {
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogsQuery {
    #[serde(default)]
    since: i64,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/jobs", get(list_jobs))
        .route("/api/jobs/{id}", get(get_job))
        .route("/api/jobs/{id}/logs", get(get_job_logs))
        .route("/api/jobs/{id}/approve", post(approve_job))
        .route("/api/jobs/{id}/cancel", post(cancel_job))
        .route("/api/jobs/{id}/input", post(submit_job_input))
}

async fn list_jobs(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListJobsQuery>,
) -> ApiResult<Json<Vec<JobSnapshot>>> {
    let limit = query.limit.unwrap_or(50).clamp(1, 500);
    let (jobs, _) = state.services.list_jobs_for(&principal, limit)?;
    Ok(Json(jobs))
}

async fn get_job(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<JobSnapshot>> {
    let job_id = JobId::from(id);
    let (job, _, _) = state.services.get_job_for(&principal, &job_id)?;
    Ok(Json(job))
}

async fn get_job_logs(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    Query(query): Query<LogsQuery>,
) -> ApiResult<Json<Vec<JobLogEntry>>> {
    let job_id = JobId::from(id);
    Ok(Json(state.services.get_job_logs_for(
        &principal,
        &job_id,
        query.since,
    )?))
}

async fn approve_job(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    Json(payload): Json<JobApprovePayload>,
) -> ApiResult<Json<JobSnapshot>> {
    require_owner(&principal)?;
    let job_id = JobId::from(id);
    let snap = if payload.approved {
        let approved = state.services.jobs.approve(&job_id)?;
        state.services.spawn_queued_job(&approved);
        approved
    } else {
        state
            .services
            .jobs
            .cancel_with_reason(&job_id, payload.reason)?
    };
    Ok(Json(snap))
}

async fn cancel_job(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<JobSnapshot>> {
    let job_id = JobId::from(id);
    Ok(Json(state.services.cancel_job_for(&principal, &job_id)?))
}

async fn submit_job_input(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    Json(payload): Json<JobInputPayload>,
) -> ApiResult<Json<JobSnapshot>> {
    require_owner(&principal)?;
    let job_id = JobId::from(id);
    let snap = state.services.jobs.submit_input(
        &job_id,
        PromptReplyParams {
            prompt_id: payload.prompt_id,
            reply: payload.reply,
            cancelled: payload.cancelled,
        },
    )?;
    Ok(Json(snap))
}
