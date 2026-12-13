use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post, put};
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ActiveInstanceRequest, AgentCapability, ColabAuthCompleteParams, ColabAuthStartResult,
    ColabOkResult, ColabSessionStopResult, ColabStopPayload, ColabTunnelPayload, ColabUpPayload,
    ComputeStatusSummary, InstanceDescriptor, JobSnapshot, JobStatus, LocalStopResponse,
    ModelDownloadPayload, ModelEntry, ModelInventorySummary, TunnelStatus,
};
use workbench_models::DownloadModelRequest;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelsQuery {
    group: Option<String>,
    #[serde(default)]
    full_sha256: bool,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/models", get(list_models))
        .route("/api/models/{id}/verify", post(verify_model))
        .route("/api/models/{id}/download", post(download_model))
        .route("/api/compute/instances", get(list_instances))
        .route("/api/compute/active", put(set_active_instance))
        .route("/api/compute/status", get(compute_status))
        .route("/api/compute/local/start", post(start_local))
        .route("/api/compute/local/stop", post(stop_local))
        .route("/api/compute/colab/auth/start", post(colab_auth_start))
        .route(
            "/api/compute/colab/auth/complete",
            post(colab_auth_complete),
        )
        .route("/api/compute/colab/auth/logout", post(colab_auth_logout))
        .route("/api/compute/colab/up", post(colab_up))
        .route("/api/compute/colab/tunnel", post(colab_tunnel))
        .route("/api/compute/colab/stop", post(colab_stop))
}

fn require_model_read(principal: &workbench_contracts::Principal) -> ApiResult<()> {
    if principal.is_owner()
        || principal.has_capability(AgentCapability::MetaRead)
        || principal.has_capability(AgentCapability::ComputeRead)
    {
        Ok(())
    } else {
        Err(ApiResponseError::forbidden(
            "Agent lacks MetaRead or ComputeRead capability",
        ))
    }
}

async fn list_models(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ModelsQuery>,
) -> ApiResult<Json<ModelInventorySummary>> {
    require_model_read(&principal)?;
    Ok(Json(
        state
            .services
            .models
            .inventory_async(query.group, query.full_sha256)
            .await?,
    ))
}

async fn verify_model(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<ModelEntry>> {
    require_model_read(&principal)?;
    let inventory = state.services.models.inventory_async(None, true).await?;
    let entry = inventory
        .entries
        .into_iter()
        .find(|m| m.id == id)
        .ok_or_else(|| ApiResponseError::not_found(format!("model '{id}'")))?;
    Ok(Json(entry))
}

async fn download_model(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
    payload: Option<Json<ModelDownloadPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let req = DownloadModelRequest {
        model_id: id,
        pre_approved: body.pre_approved,
        override_url: body.override_url,
        use_loopback_client: false,
    };
    let snap = state.services.models.enqueue_download(&principal, &req)?;
    if snap.status == JobStatus::Queued {
        state.services.spawn_model_download(snap.id.clone(), req);
    }
    Ok(Json(snap))
}

async fn list_instances(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<InstanceDescriptor>>> {
    Ok(Json(
        state.services.compute.list_instances(&principal).await?,
    ))
}

async fn set_active_instance(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ActiveInstanceRequest>,
) -> ApiResult<Json<ComputeStatusSummary>> {
    Ok(Json(
        state
            .services
            .compute
            .set_active_instance(&principal, &req.url)
            .await?,
    ))
}

async fn compute_status(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<ComputeStatusSummary>> {
    Ok(Json(state.services.compute.status(&principal).await?))
}

async fn start_local(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<InstanceDescriptor>> {
    Ok(Json(
        state
            .services
            .compute
            .start_local(&principal, Duration::from_mins(1))
            .await?,
    ))
}

async fn stop_local(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<LocalStopResponse>> {
    let stopped = state
        .services
        .compute
        .stop_local(&principal, Duration::from_secs(5))
        .await?;
    Ok(Json(LocalStopResponse { ok: true, stopped }))
}

async fn colab_auth_start(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<ColabAuthStartResult>> {
    Ok(Json(
        state
            .services
            .compute
            .colab_auth_start(&principal, CancellationToken::new())
            .await?,
    ))
}

async fn colab_auth_complete(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(params): Json<ColabAuthCompleteParams>,
) -> ApiResult<Json<ColabOkResult>> {
    Ok(Json(
        state
            .services
            .compute
            .colab_auth_complete(&principal, params, CancellationToken::new())
            .await?,
    ))
}

async fn colab_auth_logout(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<ColabOkResult>> {
    Ok(Json(
        state
            .services
            .compute
            .colab_auth_logout(&principal, CancellationToken::new())
            .await?,
    ))
}

async fn colab_up(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabUpPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let req = state
        .services
        .compute
        .build_colab_up_request(&state.services.data_dir, body);
    let snap = state.services.compute.colab_up(&principal, &req)?;
    if snap.status == JobStatus::Queued {
        state.services.spawn_colab_up(snap.id.clone(), req);
    }
    Ok(Json(snap))
}

async fn colab_tunnel(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabTunnelPayload>>,
) -> ApiResult<Json<TunnelStatus>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let spec = state
        .services
        .compute
        .build_colab_tunnel_spec(&state.services.data_dir, body);
    let status = state
        .services
        .compute
        .colab_tunnel(&principal, &spec, CancellationToken::new())
        .await?;
    Ok(Json(status))
}

async fn colab_stop(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabStopPayload>>,
) -> ApiResult<Json<ColabSessionStopResult>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let res = state
        .services
        .compute
        .colab_stop(
            &principal,
            body.session,
            body.endpoint,
            CancellationToken::new(),
        )
        .await?;
    Ok(Json(res))
}
