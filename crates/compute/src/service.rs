use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use tokio_util::sync::CancellationToken;
use workbench_auth::AuthError;
use workbench_contracts::{
    AgentCapability, ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthState,
    ColabDriveParams, ColabOkResult, ColabSessionCreateParams, ColabSessionStopParams,
    ColabSessionStopResult, ComputeStatusSummary, DomainEvent, InstanceDescriptor, InstanceKind,
    JobId, JobKind, JobSnapshot, Principal, SavedColabTunnel, Sensitivity, TunnelStatus,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::store::StudioStore;

use crate::colab::{ColabProvider, job_prompt_callback};
use crate::external::ExternalComfyProvider;
use crate::local::LocalProvider;
use crate::provider::{ColabCallOptions, ColabRemoteOps, ComputeError, ComputeProvider};
use crate::ssh_tunnel::{SshTunnelManager, SshTunnelSpec};
use crate::state::{
    clear_last_colab_tunnel, load_active_url, load_last_colab_tunnel, save_active_url,
    save_last_colab_tunnel,
};

#[derive(Debug, Clone)]
pub struct ColabUpRequest {
    pub session: String,
    pub gpu: Option<String>,
    pub drive_root: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub key_path: PathBuf,
    pub colab_exe: String,
    pub mount_drive: bool,
    pub open_tunnel: bool,
    pub pre_approved: bool,
}

impl ColabUpRequest {
    pub fn new(session: impl Into<String>, key_path: impl Into<PathBuf>) -> Self {
        Self {
            session: session.into(),
            gpu: Some("L4".to_owned()),
            drive_root: "/content/drive/MyDrive/ComfyKit".to_owned(),
            local_port: 8189,
            remote_port: 8188,
            key_path: key_path.into(),
            colab_exe: "colab".to_owned(),
            mount_drive: true,
            open_tunnel: true,
            pre_approved: false,
        }
    }
}

#[derive(Clone)]
pub struct ComputeService {
    store: StudioStore,
    events: EventBus,
    jobs: JobScheduler,
    local: LocalProvider,
    colab: ColabProvider,
    external: ExternalComfyProvider,
    tunnel: SshTunnelManager,
}

impl ComputeService {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        store: StudioStore,
        events: EventBus,
        jobs: JobScheduler,
        local: LocalProvider,
        colab: ColabProvider,
        external: ExternalComfyProvider,
        tunnel: SshTunnelManager,
    ) -> Self {
        Self {
            store,
            events,
            jobs,
            local,
            colab,
            external,
            tunnel,
        }
    }

    pub fn colab_ops(&self) -> Arc<dyn ColabRemoteOps> {
        Arc::new(self.colab.clone())
    }

    pub async fn list_instances(
        &self,
        principal: &Principal,
    ) -> Result<Vec<InstanceDescriptor>, ComputeError> {
        require_read(principal)?;
        let mut all = Vec::new();
        all.extend(self.local.discover_instances().await?);
        all.extend(self.colab.discover_instances().await?);
        all.extend(self.external.discover_instances().await?);
        Ok(all)
    }

    pub async fn active_instance(
        &self,
        principal: &Principal,
    ) -> Result<Option<InstanceDescriptor>, ComputeError> {
        let instances = self.list_instances(principal).await?;
        let saved_url = load_active_url(&self.store)?;
        if let Some(url) = saved_url
            && let Some(found) = instances.iter().find(|inst| inst.url == url)
        {
            return Ok(Some(found.clone()));
        }
        if let Some(colab) = instances
            .iter()
            .find(|inst| inst.kind == InstanceKind::Colab && inst.online)
        {
            return Ok(Some(colab.clone()));
        }
        if let Some(online) = instances.iter().find(|inst| inst.online) {
            return Ok(Some(online.clone()));
        }
        Ok(instances.into_iter().next())
    }

    pub async fn set_active_instance(
        &self,
        principal: &Principal,
        url: &str,
    ) -> Result<InstanceDescriptor, ComputeError> {
        require_control(principal)?;
        let cleaned = url.trim().trim_end_matches('/').to_owned();
        if cleaned.is_empty() {
            return Err(ComputeError::InvalidInput(
                "instance url must not be empty".to_owned(),
            ));
        }
        let instances = self.list_instances(principal).await?;
        let found = instances
            .into_iter()
            .find(|inst| inst.url == cleaned)
            .ok_or_else(|| ComputeError::NotFound(format!("instance '{cleaned}'")))?;

        save_active_url(&self.store, &found.url)?;
        self.emit_instance_status(Some(found.url.clone()), found.online);
        Ok(found)
    }

    pub async fn status(
        &self,
        principal: &Principal,
    ) -> Result<ComputeStatusSummary, ComputeError> {
        require_read(principal)?;
        let instances = self.list_instances(principal).await?;
        let active = self.active_instance(principal).await?;
        let tunnel = self.tunnel.status().await;
        let local_managed_running = self.local.is_managed_running().await;
        let colab_auth = self
            .colab
            .auth_status(CancellationToken::new())
            .await
            .unwrap_or_default();

        Ok(ComputeStatusSummary {
            active,
            instances,
            tunnel,
            colab_auth,
            local_managed_running,
        })
    }

    pub async fn start_local(
        &self,
        principal: &Principal,
        startup_timeout: Duration,
    ) -> Result<InstanceDescriptor, ComputeError> {
        require_control(principal)?;
        let desc = self.local.start_local(startup_timeout).await?;
        self.emit_instance_status(Some(desc.url.clone()), desc.online);
        Ok(desc)
    }

    pub async fn stop_local(
        &self,
        principal: &Principal,
        grace: Duration,
    ) -> Result<bool, ComputeError> {
        require_control(principal)?;
        let stopped = self.local.stop_local(grace).await?;
        if stopped {
            self.emit_instance_status(Some(self.local.url()), false);
        }
        Ok(stopped)
    }

    pub async fn colab_auth_status(
        &self,
        principal: &Principal,
        cancel: CancellationToken,
    ) -> Result<ColabAuthState, ComputeError> {
        require_read(principal)?;
        self.colab.auth_status(cancel).await
    }

    pub async fn colab_auth_start(
        &self,
        principal: &Principal,
        cancel: CancellationToken,
    ) -> Result<ColabAuthStartResult, ComputeError> {
        require_control(principal)?;
        self.colab.auth_start(cancel).await
    }

    pub async fn colab_auth_complete(
        &self,
        principal: &Principal,
        params: ColabAuthCompleteParams,
        cancel: CancellationToken,
    ) -> Result<ColabOkResult, ComputeError> {
        require_control(principal)?;
        self.colab.auth_complete(params, cancel).await
    }

    pub async fn colab_auth_logout(
        &self,
        principal: &Principal,
        cancel: CancellationToken,
    ) -> Result<ColabOkResult, ComputeError> {
        require_control(principal)?;
        self.colab.auth_logout(cancel).await
    }

    /// Enqueues a billable Colab boot (`JobKind::ColabUp`).
    /// Forces `JobStatus::AwaitingApproval` when initiated by `Principal::Agent` without
    /// explicit prior approval.
    pub fn colab_up(
        &self,
        principal: &Principal,
        req: &ColabUpRequest,
    ) -> Result<JobSnapshot, ComputeError> {
        require_control(principal)?;
        if req.session.trim().is_empty() {
            return Err(ComputeError::InvalidInput(
                "Colab session name must not be empty".to_owned(),
            ));
        }
        let requires_approval = !principal.is_owner() && !req.pre_approved;
        let snap = self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabUp,
            label: format!("Start Colab session '{}'", req.session),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: serde_json::json!({
                "session": req.session,
                "gpu": req.gpu,
                "localPort": req.local_port,
                "remotePort": req.remote_port,
                "mountDrive": req.mount_drive,
                "openTunnel": req.open_tunnel,
            }),
            requires_approval,
        })?;
        Ok(snap)
    }

    /// Executes a queued `ColabUp` job: creates/reuses session, mounts Google Drive (bridging
    /// `$/prompt_request` <-> `JobStatus::WaitingInput` <-> `$/prompt_reply`), and optionally opens
    /// the SSH tunnel while persisting `last_colab_tunnel`.
    pub async fn execute_colab_up_job(
        &self,
        job_id: &JobId,
        req: &ColabUpRequest,
    ) -> Result<TunnelStatus, ComputeError> {
        let (_, cancel) = self.jobs.mark_running(job_id)?;
        let res = self.run_colab_up_steps(job_id, req, cancel).await;
        match res {
            Ok(tunnel_status) => {
                let _ = self.jobs.complete(
                    job_id,
                    Some(&serde_json::json!({
                        "session": req.session,
                        "tunnelActive": tunnel_status.active,
                        "url": tunnel_status.url,
                    })),
                );
                Ok(tunnel_status)
            }
            Err(ComputeError::Cancelled) => {
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("Colab startup cancelled".to_owned()));
                Err(ComputeError::Cancelled)
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(err)
            }
        }
    }

    pub async fn colab_tunnel(
        &self,
        principal: &Principal,
        spec: &SshTunnelSpec,
        cancel: CancellationToken,
    ) -> Result<TunnelStatus, ComputeError> {
        require_control(principal)?;
        let status = self
            .tunnel
            .start_tunnel(spec, Some(&self.colab), cancel)
            .await?;
        save_last_colab_tunnel(
            &self.store,
            &SavedColabTunnel {
                session: spec.session.clone(),
                local_port: spec.local_port,
                remote_port: spec.remote_port,
                updated_at: Utc::now(),
            },
        )?;
        self.emit_instance_status(status.url.clone(), status.active);
        Ok(status)
    }

    pub async fn colab_stop(
        &self,
        principal: &Principal,
        session: Option<String>,
        endpoint: Option<String>,
        cancel: CancellationToken,
    ) -> Result<ColabSessionStopResult, ComputeError> {
        require_control(principal)?;
        let _ = self.tunnel.stop_tunnel().await;
        clear_last_colab_tunnel(&self.store)?;
        let stopped = self
            .colab
            .stop_session(ColabSessionStopParams { session, endpoint }, cancel)
            .await?;
        self.emit_instance_status(None, false);
        Ok(stopped)
    }

    /// Startup recovery: reloads `last_colab_tunnel` from SQLite `runtime_state`, verifies the
    /// Colab session is still active, and re-opens the local tunnel (or clears stale state).
    pub async fn recover_last_tunnel(
        &self,
        principal: &Principal,
        key_path: PathBuf,
        colab_exe: String,
        cancel: CancellationToken,
    ) -> Result<Option<TunnelStatus>, ComputeError> {
        require_control(principal)?;
        let Some(saved) = load_last_colab_tunnel(&self.store)? else {
            return Ok(None);
        };
        let sessions = self.colab.list_sessions(cancel.clone()).await?;
        let still_alive = sessions.sessions.iter().any(|s| s.name == saved.session);
        if !still_alive {
            clear_last_colab_tunnel(&self.store)?;
            return Ok(None);
        }
        let mut spec = SshTunnelSpec::new(saved.session, key_path, saved.local_port);
        spec.remote_port = saved.remote_port;
        spec.colab_exe = colab_exe;
        let status = self.colab_tunnel(principal, &spec, cancel).await?;
        Ok(Some(status))
    }

    async fn run_colab_up_steps(
        &self,
        job_id: &JobId,
        req: &ColabUpRequest,
        cancel: CancellationToken,
    ) -> Result<TunnelStatus, ComputeError> {
        let jobs_log = self.jobs.clone();
        let jid_log = job_id.clone();
        let call_opts = ColabCallOptions {
            cancel: cancel.clone(),
            on_prompt: Some(job_prompt_callback(self.jobs.clone(), job_id.clone())),
            on_log: Some(Arc::new(move |msg| {
                let _ = jobs_log.append_log(&jid_log, "info", &msg);
            })),
        };

        let listed = self.colab.list_sessions(cancel.clone()).await?;
        let exists = listed.sessions.iter().any(|s| s.name == req.session);
        if !exists {
            let _ = self.jobs.append_log(
                job_id,
                "info",
                &format!("Creating Colab session '{}'", req.session),
            );
            let _ = self
                .colab
                .create_session(
                    ColabSessionCreateParams {
                        session: req.session.clone(),
                        gpu: req.gpu.clone(),
                        retries: Some(3),
                    },
                    call_opts.clone(),
                )
                .await?;
        }

        if req.mount_drive {
            let drive_params = ColabDriveParams {
                session: req.session.clone(),
                drive_root: req.drive_root.clone(),
            };
            let checked = self
                .colab
                .check_drive(drive_params.clone(), cancel.clone())
                .await?;
            if !checked.mounted {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Mounting Google Drive");
                let mounted = self.colab.mount_drive(drive_params, call_opts).await?;
                if !mounted.mounted {
                    return Err(ComputeError::Internal(
                        "Google Drive did not mount cleanly".to_owned(),
                    ));
                }
            }
        }

        if !req.open_tunnel {
            return Ok(self.tunnel.status().await);
        }

        let mut spec = SshTunnelSpec::new(&req.session, &req.key_path, req.local_port);
        spec.remote_port = req.remote_port;
        spec.colab_exe.clone_from(&req.colab_exe);
        let status = self
            .tunnel
            .start_tunnel(&spec, Some(&self.colab), cancel)
            .await?;
        save_last_colab_tunnel(
            &self.store,
            &SavedColabTunnel {
                session: req.session.clone(),
                local_port: req.local_port,
                remote_port: req.remote_port,
                updated_at: Utc::now(),
            },
        )?;
        self.emit_instance_status(status.url.clone(), status.active);
        Ok(status)
    }

    fn emit_instance_status(&self, active_url: Option<String>, online: bool) {
        self.events.publish(
            None,
            Sensitivity::Public,
            DomainEvent::InstanceStatusChanged { active_url, online },
        );
    }
}

fn require_read(principal: &Principal) -> Result<(), ComputeError> {
    if principal.is_owner()
        || principal.has_capability(AgentCapability::ComputeRead)
        || principal.has_capability(AgentCapability::ComputeControl)
    {
        return Ok(());
    }
    Err(ComputeError::Auth(AuthError::Forbidden(
        "Agent lacks ComputeRead capability".to_owned(),
    )))
}

fn require_control(principal: &Principal) -> Result<(), ComputeError> {
    if principal.is_owner() || principal.has_capability(AgentCapability::ComputeControl) {
        return Ok(());
    }
    Err(ComputeError::Auth(AuthError::Forbidden(
        "Agent lacks ComputeControl capability".to_owned(),
    )))
}
