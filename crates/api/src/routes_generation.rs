use std::collections::BTreeMap;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use serde::Deserialize;
use workbench_contracts::{
    BatchSummary, ErrorCode, JobId, JobStatus, RunDetail, SubmitBatchRequest,
    SubmitGenerationRequest,
};
use workbench_generation::{ComfyTarget, SubmissionMeta};
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal};
use crate::routes_workflows::load_workflow_json;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunsQuery {
    limit: Option<usize>,
    #[serde(default)]
    detail: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BatchesQuery {
    limit: Option<usize>,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/studio/generation/submit", post(submit_generation))
        .route("/api/studio/batches/submit", post(submit_batch))
        .route("/api/runs", get(list_runs))
        .route("/api/runs/{id}", get(get_run).delete(delete_run))
        .route("/api/batches", get(list_batches))
        .route("/api/batches/current", get(current_batch))
        .route("/api/batches/{id}", get(get_batch))
        .route("/api/batches/{id}/cancel", post(cancel_batch))
        .route("/api/batches/{id}/resume", post(resume_batch))
}

pub(crate) async fn resolve_target(
    state: &ApiState,
    principal: &workbench_contracts::Principal,
    requested_url: Option<&str>,
) -> ComfyTarget {
    if let Some(url) = requested_url.map(str::trim).filter(|s| !s.is_empty()) {
        let norm = url.trim_end_matches('/');
        if let Ok(instances) = state.services.compute.list_instances(principal).await
            && let Some(matched) = instances
                .into_iter()
                .find(|inst| inst.url.trim_end_matches('/') == norm)
        {
            return ComfyTarget {
                url: matched.url,
                kind: format!("{:?}", matched.kind).to_ascii_lowercase(),
                name: matched.name,
            };
        }
        return ComfyTarget {
            url: url.to_owned(),
            kind: "explicit".to_owned(),
            name: url.to_owned(),
        };
    }
    if let Ok(Some(active)) = state.services.compute.active_instance(principal).await {
        return ComfyTarget {
            url: active.url,
            kind: format!("{:?}", active.kind).to_ascii_lowercase(),
            name: active.name,
        };
    }
    let port = state
        .services
        .local_overrides
        .local
        .port
        .unwrap_or(state.services.manifest.local_defaults.port);
    ComfyTarget {
        url: format!("http://127.0.0.1:{port}"),
        kind: "local".to_owned(),
        name: "Local ComfyUI".to_owned(),
    }
}

async fn submit_generation(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<SubmitGenerationRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    let (_, workflow) = load_workflow_json(&state.services, &req.workflow_name)?;
    let target = resolve_target(&state, &principal, req.instance_url.as_deref()).await;
    let mut meta = SubmissionMeta::default();
    if let Some(cid) = req
        .collection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Ok(stored) = state.services.workflows.get_collection(&principal, cid)
    {
        meta.collection_title = Some(stored.collection.title.clone());
        if let Some(sid) = req
            .scene_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            meta.scene_title = stored
                .collection
                .scenes
                .iter()
                .find(|sc| sc.id == sid)
                .map(|sc| sc.title.clone());
        }
    }
    let (batch, job) = state
        .services
        .generation
        .submit_single_with_meta(&principal, target, workflow, req, meta)?;

    if job.status == JobStatus::Queued {
        let generation = state.services.generation.clone();
        let job_id = job.id.clone();
        let batch_id = batch.id.clone();
        tokio::spawn(async move {
            let _ = generation.execute_batch_job(&job_id, &batch_id).await;
        });
    }

    Ok(Json(serde_json::json!({
        "batch": batch,
        "job": job,
    })))
}

async fn submit_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<SubmitBatchRequest>,
) -> ApiResult<Json<serde_json::Value>> {
    let mut workflows = BTreeMap::new();
    for scene in &req.scenes {
        if !workflows.contains_key(&scene.workflow_name) {
            let (_, wf) = load_workflow_json(&state.services, &scene.workflow_name)?;
            workflows.insert(scene.workflow_name.clone(), wf);
        }
    }
    let target = resolve_target(&state, &principal, req.instance_url.as_deref()).await;
    let (batch, job) = state
        .services
        .generation
        .submit_batch(&principal, target, &workflows, req)?;

    if job.status == JobStatus::Queued {
        let generation = state.services.generation.clone();
        let job_id = job.id.clone();
        let batch_id = batch.id.clone();
        tokio::spawn(async move {
            let _ = generation.execute_batch_job(&job_id, &batch_id).await;
        });
    }

    Ok(Json(serde_json::json!({
        "batch": batch,
        "job": job,
    })))
}

async fn list_runs(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<RunsQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let limit = query.limit.unwrap_or(50).clamp(1, 500);
    let value = if query.detail {
        let details = state
            .services
            .generation
            .list_run_details(&principal, limit)?;
        serde_json::to_value(details)
    } else {
        let summaries = state.services.generation.list_runs(&principal, limit)?;
        serde_json::to_value(summaries)
    }
    .map_err(|err| ApiResponseError::new(ErrorCode::InternalError, err.to_string()))?;
    Ok(Json(value))
}

async fn get_run(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<RunDetail>> {
    Ok(Json(state.services.generation.get_run(&principal, &id)?))
}

async fn delete_run(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let deleted = state.services.generation.delete_run(&principal, &id)?;
    Ok(Json(serde_json::json!({
        "ok": deleted,
        "deleted": deleted,
        "id": id,
    })))
}

async fn list_batches(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<BatchesQuery>,
) -> ApiResult<Json<Vec<BatchSummary>>> {
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    Ok(Json(
        state.services.generation.list_batches(&principal, limit)?,
    ))
}

async fn current_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Option<BatchSummary>>> {
    Ok(Json(state.services.generation.current_batch(&principal)?))
}

async fn get_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<BatchSummary>> {
    Ok(Json(state.services.generation.get_batch(&principal, &id)?))
}

async fn cancel_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let _batch = state.services.generation.get_batch(&principal, &id)?;
    let job_id: Option<String> = state.services.store.with_read(|conn| {
        conn.query_row(
            "SELECT id FROM jobs \
             WHERE kind = 'studioBatch' \
               AND status IN ('queued', 'running', 'awaitingApproval', 'waitingInput') \
               AND json_extract(payload_json, '$.batchId') = ?1 \
             ORDER BY created_at DESC LIMIT 1",
            params![&id],
            |row| row.get(0),
        )
        .optional()
        .map_err(StoreError::from)
    })?;

    let cancelled_job = if let Some(jid) = job_id {
        Some(state.services.jobs.cancel(&JobId::from(jid))?)
    } else {
        None
    };

    let now_str = chrono::Utc::now().to_rfc3339();
    let updated_items: usize = state.services.store.with_write(|tx| {
        let rows = tx
            .execute(
                "UPDATE batch_items SET status = 'cancelled', error = 'Cancelled' \
                 WHERE batch_id = ?1 AND status IN ('queued', 'submitting', 'running')",
                params![&id],
            )
            .map_err(StoreError::from)?;
        if rows > 0 {
            tx.execute(
                "UPDATE batches SET updated_at = ?1 WHERE id = ?2",
                params![&now_str, &id],
            )
            .map_err(StoreError::from)?;
        }
        Ok::<_, StoreError>(rows)
    })?;

    let updated_batch = state.services.generation.get_batch(&principal, &id)?;

    Ok(Json(serde_json::json!({
        "batchId": id,
        "cancelled": cancelled_job.is_some() || updated_items > 0,
        "job": cancelled_job,
        "batch": updated_batch,
    })))
}

async fn resume_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let (batch, job) = state.services.generation.resume_batch(&principal, &id)?;
    if job.status == JobStatus::Queued {
        let generation = state.services.generation.clone();
        let job_id = job.id.clone();
        let batch_id = batch.id.clone();
        tokio::spawn(async move {
            let _ = generation.execute_batch_job(&job_id, &batch_id).await;
        });
    }
    Ok(Json(serde_json::json!({
        "batch": batch,
        "job": job,
    })))
}
