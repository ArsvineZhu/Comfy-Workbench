use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::routing::{get, post};
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabFetchModelsRequest, ColabSyncRequest};
use workbench_contracts::{
    AgentCapability, ColabFetchModelsPayload, ColabSharePayload, ColabShareResponse,
    ColabSyncPayload, ComputePreflightResponse, CreateSshKeyResponse, JobKind, JobPayload,
    JobSnapshot, JobStatus, Principal,
};
use workbench_platform::jobs::EnqueueJobRequest;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/compute/preflight", get(compute_preflight))
        .route("/api/compute/ssh-key", post(create_ssh_key))
        .route("/api/compute/local/sync", post(local_sync))
        .route("/api/compute/colab/fetch-models", post(colab_fetch_models))
        .route("/api/compute/colab/sync", post(colab_sync))
        .route("/api/compute/colab/share", post(colab_share))
}

fn require_compute_read(principal: &Principal) -> ApiResult<()> {
    if principal.is_owner()
        || principal.has_capability(AgentCapability::MetaRead)
        || principal.has_capability(AgentCapability::ComputeRead)
        || principal.has_capability(AgentCapability::ComputeControl)
    {
        Ok(())
    } else {
        Err(ApiResponseError::forbidden(
            "Agent lacks ComputeRead capability",
        ))
    }
}

fn require_compute_control(principal: &Principal) -> ApiResult<()> {
    if principal.is_owner() || principal.has_capability(AgentCapability::ComputeControl) {
        Ok(())
    } else {
        Err(ApiResponseError::forbidden(
            "Agent lacks ComputeControl capability",
        ))
    }
}

async fn compute_preflight(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<ComputePreflightResponse>> {
    require_compute_read(&principal)?;
    Ok(Json(
        state
            .services
            .compute
            .build_preflight(&principal, &state.services.data_dir)
            .await,
    ))
}

async fn create_ssh_key(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<CreateSshKeyResponse>> {
    Ok(Json(
        state
            .services
            .compute
            .create_ssh_key(&principal, &state.services.data_dir)
            .await?,
    ))
}

async fn local_sync(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<JobSnapshot>> {
    require_owner(&principal)?;
    let snap = state.services.jobs.enqueue(EnqueueJobRequest {
        kind: JobKind::LocalSync,
        label: "Sync bundled nodes to local ComfyUI".to_owned(),
        origin_principal_id: principal.id().to_owned(),
        resource_ref: None,
        payload: JobPayload::LocalSync,
        requires_approval: false,
    })?;
    state.services.spawn_local_sync(snap.id.clone());
    Ok(Json(snap))
}

async fn colab_fetch_models(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabFetchModelsPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let req = ColabFetchModelsRequest {
        session: body.session.filter(|s| !s.trim().is_empty()),
        verify: body.verify,
        pre_approved: body.pre_approved,
    };
    let snap = state
        .services
        .compute
        .enqueue_colab_fetch_models(&principal, &req)?;
    if snap.status == JobStatus::Queued {
        state
            .services
            .spawn_colab_fetch_models(snap.id.clone(), req);
    }
    Ok(Json(snap))
}

async fn colab_sync(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabSyncPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let session = state.services.compute.resolve_colab_session(body.session);
    let key_path = state
        .services
        .compute
        .resolve_ssh_key_path(&state.services.data_dir);
    let req = ColabSyncRequest {
        session,
        ssh_key_path: key_path.is_file().then_some(key_path),
        workflows_only: body.workflows_only,
        plugins_only: body.plugins_only,
        restart: body.restart,
        pre_approved: body.pre_approved,
    };
    let snap = state
        .services
        .compute
        .enqueue_colab_sync(&principal, &req)?;
    if snap.status == JobStatus::Queued {
        state.services.spawn_colab_sync(snap.id.clone(), req);
    }
    Ok(Json(snap))
}

async fn colab_share(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabSharePayload>>,
) -> ApiResult<Json<ColabShareResponse>> {
    require_compute_control(&principal)?;
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let session = state.services.compute.resolve_colab_session(body.session);
    let remote_port = body
        .remote_port
        .or(state.services.local_overrides.colab.remote_port)
        .unwrap_or(state.services.manifest.colab_defaults.remote_port);

    if !principal.is_owner() {
        let snap = state.services.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabSync,
            label: format!("Share Colab session '{session}' (port {remote_port})"),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::ColabShare {
                session: session.clone(),
                remote_port,
            },
            requires_approval: true,
        })?;
        return Ok(Json(ColabShareResponse {
            url: String::new(),
            active: false,
            session: Some(session),
            remote_port: Some(remote_port),
            status: Some(JobStatus::AwaitingApproval),
            job: Some(snap),
        }));
    }

    let url = state
        .services
        .compute
        .colab_share(&principal, &session, remote_port, CancellationToken::new())
        .await?;
    Ok(Json(ColabShareResponse {
        url,
        active: true,
        session: Some(session),
        remote_port: Some(remote_port),
        status: None,
        job: None,
    }))
}
