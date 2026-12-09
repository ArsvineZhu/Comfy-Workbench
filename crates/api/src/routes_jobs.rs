use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use serde::Deserialize;
use workbench_contracts::{
    AccessLevel, JobApprovePayload, JobId, JobInputPayload, JobLogEntry, JobSnapshot, Principal,
    PromptReplyParams, ResourceKind, ResourceRef,
};
use workbench_core::AppServices;
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::error::{ApiResponseError, ApiResult};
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
    let jobs = state.services.jobs.list(limit)?;
    let sanitized = jobs
        .into_iter()
        .map(|job| sanitize_job_for_principal(&state.services, &principal, job))
        .collect();
    Ok(Json(sanitized))
}

async fn get_job(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<JobSnapshot>> {
    let job_id = JobId::from(id.clone());
    let job = state
        .services
        .jobs
        .snapshot(&job_id)?
        .ok_or_else(|| ApiResponseError::not_found(format!("job '{id}'")))?;
    Ok(Json(sanitize_job_for_principal(
        &state.services,
        &principal,
        job,
    )))
}

async fn get_job_logs(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    Query(query): Query<LogsQuery>,
) -> ApiResult<Json<Vec<JobLogEntry>>> {
    let job_id = JobId::from(id.clone());
    let job = state
        .services
        .jobs
        .snapshot(&job_id)?
        .ok_or_else(|| ApiResponseError::not_found(format!("job '{id}'")))?;
    if !can_view_job_details(&state.services, &principal, &job) {
        return Err(ApiResponseError::forbidden(
            "Agent lacks permission to inspect logs for this job",
        ));
    }
    Ok(Json(state.services.jobs.logs_since(&job_id, query.since)?))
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
        crate::job_dispatch::spawn_approved_job(state.services.clone(), &approved);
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
    let job_id = JobId::from(id.clone());
    let existing = state
        .services
        .jobs
        .snapshot(&job_id)?
        .ok_or_else(|| ApiResponseError::not_found(format!("job '{id}'")))?;
    if !principal.is_owner() && existing.origin_principal_id != principal.id() {
        return Err(ApiResponseError::forbidden(
            "Agent may only cancel jobs it originated",
        ));
    }
    Ok(Json(state.services.jobs.cancel(&job_id)?))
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

fn lookup_job_resource_ref(services: &AppServices, job_id: &JobId) -> Option<ResourceRef> {
    let row: Option<(Option<String>, Option<String>)> = services
        .store
        .with_read(|conn| {
            conn.query_row(
                "SELECT resource_kind, resource_id FROM jobs WHERE id = ?1",
                params![job_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(StoreError::from)
        })
        .ok()
        .flatten();
    let (Some(kind_raw), Some(id)) = row? else {
        return None;
    };
    let kind = match kind_raw.as_str() {
        "collection" => ResourceKind::Collection,
        "scene" => ResourceKind::Scene,
        "run" => ResourceKind::Run,
        "asset" => ResourceKind::Asset,
        "loraProject" => ResourceKind::LoraProject,
        _ => return None,
    };
    Some(ResourceRef { kind, id })
}

fn can_view_job_details(services: &AppServices, principal: &Principal, job: &JobSnapshot) -> bool {
    if principal.is_owner() {
        return true;
    }
    match lookup_job_resource_ref(services, &job.id) {
        Some(res) => services
            .auth
            .check_access(principal, res.kind, &res.id, AccessLevel::Read)
            .is_ok(),
        None => job.origin_principal_id == principal.id(),
    }
}

fn sanitize_job_for_principal(
    services: &AppServices,
    principal: &Principal,
    mut job: JobSnapshot,
) -> JobSnapshot {
    if can_view_job_details(services, principal, &job) {
        return job;
    }
    job.result = None;
    job.pending_prompt = None;
    job.error = job.error.map(|_| "[redacted]".to_owned());
    job
}
