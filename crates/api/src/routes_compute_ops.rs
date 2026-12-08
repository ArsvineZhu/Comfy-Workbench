use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::routing::{get, post};
use serde::Deserialize;
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabFetchModelsRequest, ColabSyncRequest, install_bundled_nodes};
use workbench_contracts::{AgentCapability, JobKind, JobSnapshot, JobStatus, Principal};
use workbench_platform::jobs::EnqueueJobRequest;

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ColabFetchModelsPayload {
    session: Option<String>,
    #[serde(default)]
    verify: bool,
    #[serde(default)]
    pre_approved: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools)]
struct ColabSyncPayload {
    session: Option<String>,
    #[serde(default)]
    workflows_only: bool,
    #[serde(default)]
    plugins_only: bool,
    #[serde(default)]
    restart: bool,
    #[serde(default)]
    pre_approved: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ColabSharePayload {
    session: Option<String>,
    remote_port: Option<u16>,
}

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
) -> ApiResult<Json<Value>> {
    require_compute_read(&principal)?;

    let uv_path = find_executable_on_path("uv");
    let worker_ready = state
        .services
        .repo_root
        .as_ref()
        .is_some_and(|root| root.join("python/workbench_worker").is_dir());

    let ssh_path = std::env::var("COMFY_WORKBENCH_SSH_EXE")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| find_executable_on_path("ssh"));
    let key_path = resolve_ssh_key_path(&state);
    let key_ready = key_path.is_file();

    let hf_configured = state.services.secrets.has("hf_token").unwrap_or(false);
    let auth_state = tokio::time::timeout(
        Duration::from_secs(10),
        state
            .services
            .compute
            .colab_auth_status(&principal, CancellationToken::new()),
    )
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default();
    let google_authenticated = auth_state.authenticated;
    let google_detail = if google_authenticated {
        auth_state
            .account
            .unwrap_or_else(|| "configured".to_owned())
    } else {
        auth_state
            .error
            .unwrap_or_else(|| "not_signed_in".to_owned())
    };
    let manifest_ready = !state.services.manifest.models.is_empty();

    let expose_path = |opt: Option<PathBuf>| -> String {
        if principal.is_owner() {
            opt.map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default()
        } else {
            String::new()
        }
    };

    Ok(Json(serde_json::json!({
        "uvReady": uv_path.is_some(),
        "workerReady": worker_ready,
        "sshClient": {
            "ready": ssh_path.is_some(),
            "path": expose_path(ssh_path),
        },
        "sshKey": {
            "ready": key_ready,
            "path": if principal.is_owner() {
                key_path.to_string_lossy().into_owned()
            } else {
                String::new()
            },
        },
        "googleAuth": {
            "authenticated": google_authenticated,
            "detail": google_detail,
        },
        "hfTokenConfigured": hf_configured,
        "manifestReady": manifest_ready,
    })))
}

async fn create_ssh_key(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Value>> {
    require_owner(&principal)?;
    let key_path = resolve_ssh_key_path(&state);
    if key_path.is_file() {
        return Ok(Json(serde_json::json!({
            "ok": true,
            "ready": true,
            "created": false,
            "path": key_path.to_string_lossy(),
        })));
    }

    if let Some(parent) = key_path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| {
            ApiResponseError::bad_request(format!("Failed to create SSH key directory: {err}"))
        })?;
    }

    let mut cmd = Command::new("ssh-keygen");
    cmd.args(["-t", "ed25519", "-N", "", "-q", "-f"])
        .arg(&key_path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let output = cmd
        .output()
        .map_err(|err| ApiResponseError::bad_request(format!("Failed to run ssh-keygen: {err}")))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ApiResponseError::bad_request(format!(
            "ssh-keygen failed: {}",
            stderr.trim()
        )));
    }

    Ok(Json(serde_json::json!({
        "ok": true,
        "ready": key_path.is_file(),
        "created": true,
        "path": key_path.to_string_lossy(),
    })))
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
        payload: serde_json::json!({ "target": "local" }),
        requires_approval: false,
    })?;

    let services = state.services.clone();
    let job_id = snap.id.clone();
    tokio::spawn(async move {
        let Ok((_, _cancel)) = services.jobs.mark_running(&job_id) else {
            return;
        };
        let Some(repo_root) = services.repo_root.clone() else {
            let _ = services
                .jobs
                .fail(&job_id, "Repository root unavailable for bundled node sync");
            return;
        };
        let Some(comfy_root) = services
            .local_overrides
            .local
            .comfy_root
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        else {
            let _ = services
                .jobs
                .fail(&job_id, "Local ComfyUI root is not configured");
            return;
        };
        let target_dir = Path::new(comfy_root).join("custom_nodes");
        match install_bundled_nodes(&services.manifest, &repo_root, &target_dir) {
            Ok(report) => {
                let synced_count: usize = report.synced_nodes.values().map(Vec::len).sum();
                let _ = services.jobs.append_log(
                    &job_id,
                    "info",
                    &format!("Synced {synced_count} bundled node files"),
                );
                let _ = services.jobs.complete(
                    &job_id,
                    Some(&serde_json::json!({
                        "nodes": report.synced_nodes,
                        "fileCount": synced_count,
                    })),
                );
            }
            Err(err) => {
                let _ = services.jobs.fail(&job_id, err.to_string());
            }
        }
    });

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
        let compute = state.services.compute.clone();
        let jid = snap.id.clone();
        tokio::spawn(async move {
            let _ = compute.execute_colab_fetch_models_job(&jid, &req).await;
        });
    }
    Ok(Json(snap))
}

async fn colab_sync(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabSyncPayload>>,
) -> ApiResult<Json<JobSnapshot>> {
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let session = resolve_colab_session(&state, body.session);
    let key_path = resolve_ssh_key_path(&state);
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
        let compute = state.services.compute.clone();
        let jid = snap.id.clone();
        tokio::spawn(async move {
            let _ = compute.execute_colab_sync_job(&jid, &req).await;
        });
    }
    Ok(Json(snap))
}

async fn colab_share(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    payload: Option<Json<ColabSharePayload>>,
) -> ApiResult<Json<Value>> {
    require_compute_control(&principal)?;
    let body = payload.map(|Json(p)| p).unwrap_or_default();
    let session = resolve_colab_session(&state, body.session);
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
            payload: serde_json::json!({
                "action": "share",
                "session": session,
                "remotePort": remote_port,
            }),
            requires_approval: true,
        })?;
        return Ok(Json(serde_json::json!({
            "url": "",
            "status": JobStatus::AwaitingApproval.as_str(),
            "job": snap,
        })));
    }

    let url = state
        .services
        .compute
        .colab_share(&principal, &session, remote_port, CancellationToken::new())
        .await?;
    Ok(Json(serde_json::json!({
        "url": url,
        "active": true,
        "session": session,
        "remotePort": remote_port,
    })))
}

fn resolve_colab_session(state: &ApiState, explicit: Option<String>) -> String {
    explicit
        .filter(|s| !s.trim().is_empty())
        .or_else(|| state.services.local_overrides.colab.session.clone())
        .unwrap_or_else(|| state.services.manifest.colab_defaults.session.clone())
}

pub(crate) fn expand_home_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        let home = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .filter(|v| !v.is_empty());
        if let Some(home_dir) = home {
            let rest = trimmed[1..].trim_start_matches(['/', '\\']);
            return if rest.is_empty() {
                PathBuf::from(home_dir)
            } else {
                PathBuf::from(home_dir).join(rest)
            };
        }
    }
    PathBuf::from(trimmed)
}

pub(crate) fn resolve_ssh_key_path_for(services: &workbench_core::AppServices) -> PathBuf {
    services
        .local_overrides
        .colab
        .ssh_key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let def = services.manifest.colab_defaults.ssh_key_path.trim();
            (!def.is_empty()).then_some(def)
        })
        .map_or_else(|| services.data_dir.join("colab_ssh_key"), expand_home_path)
}

pub(crate) fn resolve_ssh_key_path(state: &ApiState) -> PathBuf {
    resolve_ssh_key_path_for(&state.services)
}

fn find_executable_on_path(program: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let candidates = [format!("{program}.exe"), program.to_owned()];
    #[cfg(not(windows))]
    let candidates = [program.to_owned()];

    for dir in std::env::split_paths(&path_var) {
        for name in &candidates {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}
