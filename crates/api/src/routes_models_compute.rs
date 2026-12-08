use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{get, post, put};
use serde::Deserialize;
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabUpRequest, SshTunnelSpec, resolve_colab_exe};
use workbench_contracts::{
    ActiveInstanceRequest, AgentCapability, ColabAuthCompleteParams, ColabAuthStartResult,
    ColabOkResult, ColabSessionStopResult, ComputeStatusSummary, InstanceDescriptor, JobSnapshot,
    JobStatus, ModelEntry, ModelInventorySummary, TunnelStatus,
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelDownloadPayload {
    #[serde(default)]
    pre_approved: bool,
    override_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ColabUpPayload {
    session: Option<String>,
    gpu: Option<String>,
    profile: Option<String>,
    stage_profile: Option<String>,
    stage_source: Option<String>,
    ephemeral: Option<bool>,
    port: Option<u16>,
    drive_root: Option<String>,
    local_port: Option<u16>,
    remote_port: Option<u16>,
    key_path: Option<String>,
    colab_exe: Option<String>,
    mount_drive: Option<bool>,
    deploy_comfyui: Option<bool>,
    open_tunnel: Option<bool>,
    #[serde(default)]
    pre_approved: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ColabTunnelPayload {
    session: Option<String>,
    local_port: Option<u16>,
    remote_port: Option<u16>,
    key_path: Option<String>,
    colab_exe: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ColabStopPayload {
    session: Option<String>,
    endpoint: Option<String>,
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
            .inventory(query.group.as_deref(), query.full_sha256)?,
    ))
}

async fn verify_model(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<ModelEntry>> {
    require_model_read(&principal)?;
    let inventory = state.services.models.inventory(None, true)?;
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
        let models = state.services.models.clone();
        let jid = snap.id.clone();
        tokio::spawn(async move {
            let _ = models.execute_download_job(&jid, &req).await;
        });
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
) -> ApiResult<Json<serde_json::Value>> {
    let stopped = state
        .services
        .compute
        .stop_local(&principal, Duration::from_secs(5))
        .await?;
    Ok(Json(serde_json::json!({ "ok": true, "stopped": stopped })))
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
    let defaults = &state.services.manifest.colab_defaults;
    let overrides = &state.services.local_overrides.colab;

    let session = body
        .session
        .or_else(|| overrides.session.clone())
        .unwrap_or_else(|| defaults.session.clone());
    let key_path = body
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(
            || crate::routes_compute_ops::resolve_ssh_key_path(&state),
            crate::routes_compute_ops::expand_home_path,
        );

    let mut req = ColabUpRequest::new(session, key_path);
    req.gpu = body
        .gpu
        .or_else(|| overrides.gpu.clone())
        .or_else(|| Some(defaults.gpu.clone()));
    req.drive_root = body
        .drive_root
        .or_else(|| overrides.drive_root.clone())
        .unwrap_or_else(|| defaults.drive_root.clone());
    req.remote_comfy_root = overrides
        .remote_comfy_root
        .clone()
        .unwrap_or_else(|| defaults.remote_comfy_root.clone());
    req.remote_nvme_models = overrides
        .remote_nvme_models
        .clone()
        .unwrap_or_else(|| defaults.remote_nvme_models.clone());
    req.local_port = body
        .port
        .or(body.local_port)
        .or(overrides.local_port)
        .unwrap_or(defaults.local_port);
    req.remote_port = body
        .remote_port
        .or(overrides.remote_port)
        .unwrap_or(defaults.remote_port);
    req.colab_exe = body
        .colab_exe
        .unwrap_or_else(|| resolve_colab_exe(state.services.repo_root.as_deref(), "colab"));
    req.stage_profile = body
        .stage_profile
        .or(body.profile)
        .or_else(|| overrides.stage_profile.clone())
        .or_else(|| Some(defaults.stage_profile.clone()));
    req.stage_source = body
        .stage_source
        .or_else(|| overrides.stage_source.clone())
        .or_else(|| Some(defaults.stage_source.clone()));
    req.ephemeral = body
        .ephemeral
        .or(overrides.ephemeral_output)
        .unwrap_or(defaults.ephemeral_output);
    req.pin_commits = overrides.pin_commits.unwrap_or(defaults.pin_commits);
    req.ssh_connect_timeout = overrides
        .ssh_connect_timeout
        .unwrap_or(defaults.ssh_connect_timeout);
    req.ssh_startup_timeout = overrides
        .ssh_startup_timeout
        .unwrap_or(defaults.ssh_startup_timeout);
    if let Some(mount) = body.mount_drive {
        req.mount_drive = mount;
    }
    if let Some(deploy) = body.deploy_comfyui {
        req.deploy_comfyui = deploy;
    }
    if let Some(open) = body.open_tunnel {
        req.open_tunnel = open;
    }
    req.pre_approved = body.pre_approved;

    let snap = state.services.compute.colab_up(&principal, &req)?;
    if snap.status == JobStatus::Queued {
        let compute = state.services.compute.clone();
        let jid = snap.id.clone();
        tokio::spawn(async move {
            let _ = compute.execute_colab_up_job(&jid, &req).await;
        });
    }
    Ok(Json(snap))
}

async fn colab_tunnel(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabTunnelPayload>>,
) -> ApiResult<Json<TunnelStatus>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let defaults = &state.services.manifest.colab_defaults;
    let overrides = &state.services.local_overrides.colab;
    let session = body
        .session
        .or_else(|| overrides.session.clone())
        .unwrap_or_else(|| defaults.session.clone());
    let key_path = body
        .key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(
            || crate::routes_compute_ops::resolve_ssh_key_path(&state),
            crate::routes_compute_ops::expand_home_path,
        );
    let local_port = body
        .local_port
        .or(overrides.local_port)
        .unwrap_or(defaults.local_port);
    let mut spec = SshTunnelSpec::new(session, key_path, local_port);
    spec.remote_port = body
        .remote_port
        .or(overrides.remote_port)
        .unwrap_or(defaults.remote_port);
    spec.colab_exe = body
        .colab_exe
        .unwrap_or_else(|| resolve_colab_exe(state.services.repo_root.as_deref(), "colab"));
    spec.connect_timeout_secs = overrides
        .ssh_connect_timeout
        .unwrap_or(defaults.ssh_connect_timeout);
    spec.startup_timeout = Duration::from_secs(
        overrides
            .ssh_startup_timeout
            .unwrap_or(defaults.ssh_startup_timeout),
    );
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
