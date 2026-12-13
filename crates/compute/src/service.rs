use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use workbench_auth::AuthError;
use workbench_contracts::{
    AgentCapability, ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthState,
    ColabDriveParams, ColabOkResult, ColabSessionStopParams, ColabSessionStopResult,
    ColabSyncJobPayload, ColabUpJobPayload, ComputeStatusSummary, DomainEvent, InstanceDescriptor,
    InstanceKind, JobId, JobKind, JobPayload, JobResultPayload, JobSnapshot, Principal,
    Sensitivity, TunnelStatus,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::store::StudioStore;

use crate::colab::{ColabProvider, job_prompt_callback};
use crate::colab_jobs::{LiveSyncOptions, run_fetch_models_pipeline, run_live_sync_steps};
use crate::colab_ops::{
    ColabRuntimeContext, build_local_config_summary, ensure_colab_session,
    merge_untracked_colab_sessions, persist_tunnel, resolve_colab_exe, run_colab_deploy_steps,
    run_colab_share_cmd, to_colab_usage_summary, wait_tunnel_comfy_ready,
};
use crate::colab_requests::{
    ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest, default_local_comfy_host,
};
use crate::external::ExternalComfyProvider;
use crate::local::LocalProvider;
use crate::provider::{ColabCallOptions, ColabRemoteOps, ComputeError, ComputeProvider};
use crate::ssh_tunnel::{SshTunnelManager, SshTunnelSpec};
use crate::stage_catalog::build_stage_catalog;
use crate::state::{
    clear_active_url, clear_last_colab_tunnel, load_active_url, load_last_colab_tunnel,
    save_active_url,
};

const STATUS_RPC_TIMEOUT: Duration = Duration::from_secs(10);
const TUNNEL_READY_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone)]
pub struct ComputeService {
    pub(crate) store: StudioStore,
    events: EventBus,
    pub(crate) jobs: JobScheduler,
    local: LocalProvider,
    pub(crate) colab: ColabProvider,
    external: ExternalComfyProvider,
    pub(crate) tunnel: SshTunnelManager,
    pub(crate) context: Option<ColabRuntimeContext>,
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
            context: None,
        }
    }

    #[must_use]
    pub fn with_runtime_context(mut self, context: ColabRuntimeContext) -> Self {
        self.context = Some(context);
        self
    }

    pub fn colab_ops(&self) -> Arc<dyn ColabRemoteOps> {
        Arc::new(self.colab.clone())
    }

    fn call_opts(&self, job_id: &JobId, cancel: CancellationToken) -> ColabCallOptions {
        let (jobs_log, jid_log) = (self.jobs.clone(), job_id.clone());
        ColabCallOptions {
            cancel,
            on_prompt: Some(job_prompt_callback(self.jobs.clone(), job_id.clone())),
            on_log: Some(Arc::new(move |msg| {
                let _ = jobs_log.append_log(&jid_log, "info", &msg);
            })),
        }
    }

    pub async fn list_instances(
        &self,
        principal: &Principal,
    ) -> Result<Vec<InstanceDescriptor>, ComputeError> {
        require_read(principal)?;
        let tunnel_status = self.tunnel.status().await;
        let local_url = self.local.url();
        let skip_local = tunnel_status.url.as_deref() == Some(local_url.trim_end_matches('/'));
        let (local_res, colab_res, ext_res) = tokio::join!(
            async {
                if skip_local {
                    Ok(Vec::new())
                } else {
                    self.local.discover_instances().await
                }
            },
            self.colab.discover_instances(),
            self.external.discover_instances(),
        );
        let mut all = local_res?;
        all.extend(colab_res?);
        all.extend(ext_res?);
        Ok(all)
    }

    fn select_active_instance(
        &self,
        instances: &[InstanceDescriptor],
    ) -> Result<Option<InstanceDescriptor>, ComputeError> {
        if let Some(url) = load_active_url(&self.store)?
            && let Some(found) = instances.iter().find(|inst| inst.url == url)
        {
            return Ok(Some(found.clone()));
        }
        Ok(instances
            .iter()
            .find(|i| i.kind == InstanceKind::Colab && i.online)
            .or_else(|| instances.iter().find(|i| i.online))
            .or_else(|| instances.first())
            .cloned())
    }

    pub async fn active_instance(
        &self,
        principal: &Principal,
    ) -> Result<Option<InstanceDescriptor>, ComputeError> {
        let instances = self.list_instances(principal).await?;
        self.select_active_instance(&instances)
    }

    pub async fn set_active_instance(
        &self,
        principal: &Principal,
        url: &str,
    ) -> Result<ComputeStatusSummary, ComputeError> {
        require_control(principal)?;
        let cleaned = url.trim().trim_end_matches('/').to_owned();
        if cleaned.is_empty() {
            clear_active_url(&self.store)?;
            let summary = self.status(principal).await?;
            let active_online = summary.active.as_ref().is_some_and(|a| a.online);
            self.emit_instance_status(
                summary.active.as_ref().map(|a| a.url.clone()),
                active_online,
            );
            return Ok(summary);
        }
        let instances = self.list_instances(principal).await?;
        let found = instances
            .iter()
            .find(|inst| inst.url == cleaned)
            .cloned()
            .ok_or_else(|| ComputeError::NotFound(format!("instance '{cleaned}'")))?;
        save_active_url(&self.store, &found.url)?;
        self.emit_instance_status(Some(found.url), found.online);
        self.status_with_instances(principal, instances).await
    }

    pub async fn status(
        &self,
        principal: &Principal,
    ) -> Result<ComputeStatusSummary, ComputeError> {
        require_read(principal)?;
        let instances = self.list_instances(principal).await?;
        self.status_with_instances(principal, instances).await
    }

    async fn status_with_instances(
        &self,
        principal: &Principal,
        mut instances: Vec<InstanceDescriptor>,
    ) -> Result<ComputeStatusSummary, ComputeError> {
        let ((mut tunnel, local_managed_running), auth_res) = tokio::join!(
            async { tokio::join!(self.tunnel.status(), self.local.is_managed_running()) },
            tokio::time::timeout(
                STATUS_RPC_TIMEOUT,
                self.colab.auth_status(CancellationToken::new())
            ),
        );
        let colab_auth = auth_res.ok().and_then(Result::ok).unwrap_or_default();
        let (colab_usage, colab_usage_error) = if colab_auth.authenticated {
            let (usage_res, sessions_res) = tokio::join!(
                tokio::time::timeout(
                    STATUS_RPC_TIMEOUT,
                    self.colab.usage(CancellationToken::new())
                ),
                tokio::time::timeout(
                    STATUS_RPC_TIMEOUT,
                    self.colab.list_sessions(CancellationToken::new())
                ),
            );
            if let Ok(Ok(listed)) = sessions_res {
                merge_untracked_colab_sessions(&mut instances, listed.sessions);
            }
            match usage_res {
                Ok(Ok(u)) => (Some(to_colab_usage_summary(&u)), None),
                Ok(Err(err)) => (None, Some(err.to_string())),
                Err(_) => (None, Some("Timed out querying Colab usage".to_owned())),
            }
        } else {
            (None, None)
        };
        if tunnel.active
            && let Some(tunnel_url) = tunnel.url.as_deref()
        {
            tunnel.online = instances
                .iter()
                .any(|inst| inst.url == tunnel_url && inst.online);
        }
        let active = self.select_active_instance(&instances)?;
        let local_config = self
            .context
            .as_ref()
            .map(|ctx| build_local_config_summary(ctx, principal));
        let stage_catalog = if let Some(ctx) = self.context.as_ref() {
            build_stage_catalog(&ctx.manifest, &ctx.local_overrides)
        } else {
            build_stage_catalog(
                &ColabRuntimeContext::fallback_manifest()?,
                &workbench_platform::config::LocalOverrides::default(),
            )
        };
        Ok(ComputeStatusSummary {
            active,
            instances,
            tunnel,
            colab_auth,
            colab_usage,
            colab_usage_error,
            local_config,
            local_managed_running,
            stage_catalog,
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

    pub async fn colab_tunnel(
        &self,
        principal: &Principal,
        spec: &SshTunnelSpec,
        cancel: CancellationToken,
    ) -> Result<TunnelStatus, ComputeError> {
        require_control(principal)?;
        let mut resolved = spec.clone();
        resolved.colab_exe = resolve_colab_exe(
            self.context.as_ref().and_then(|c| c.repo_root.as_deref()),
            &spec.colab_exe,
        );
        let mut status = self
            .tunnel
            .start_tunnel(&resolved, Some(&self.colab), cancel.clone())
            .await?;
        persist_tunnel(
            &self.store,
            &resolved.session,
            resolved.local_port,
            resolved.remote_port,
        )?;
        if let Some(url) = status.url.as_deref() {
            status.online =
                wait_tunnel_comfy_ready(self.colab.network(), url, Duration::from_secs(6), &cancel)
                    .await
                    .unwrap_or(false);
        }
        self.emit_instance_status(status.url.clone(), status.online);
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
        let clean = |v: Option<String>| v.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        let (clean_session, clean_endpoint) = (clean(session), clean(endpoint));
        let tunnel_session = self.tunnel.status().await.session;
        let saved_session = load_last_colab_tunnel(&self.store)?.map(|t| t.session);
        let _ = self.tunnel.stop_tunnel().await;
        clear_last_colab_tunnel(&self.store)?;

        let mut resolved_session = if clean_session.is_some() || clean_endpoint.is_some() {
            clean_session
        } else {
            tunnel_session.or(saved_session)
        };
        if resolved_session.is_none() && clean_endpoint.is_none() {
            let listed = self.colab.list_sessions(cancel.clone()).await?;
            let preferred = self.context.as_ref().and_then(|ctx| {
                ctx.local_overrides
                    .colab
                    .session
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or(Some(ctx.manifest.colab_defaults.session.as_str()))
                    .map(ToOwned::to_owned)
            });
            resolved_session = preferred
                .filter(|pref| listed.sessions.iter().any(|s| &s.name == pref))
                .or_else(|| listed.sessions.first().map(|s| s.name.clone()));
            if resolved_session.is_none() {
                self.emit_instance_status(None, false);
                return Ok(ColabSessionStopResult { stopped: false });
            }
        }
        let stopped = self
            .colab
            .stop_session(
                ColabSessionStopParams {
                    session: resolved_session,
                    endpoint: clean_endpoint,
                    ..ColabSessionStopParams::default()
                },
                cancel,
            )
            .await?;
        self.emit_instance_status(None, false);
        Ok(stopped)
    }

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
        if !sessions.sessions.iter().any(|s| s.name == saved.session) {
            clear_last_colab_tunnel(&self.store)?;
            return Ok(None);
        }
        let mut spec = SshTunnelSpec::new(saved.session, key_path, saved.local_port);
        spec.remote_port = saved.remote_port;
        spec.colab_exe = resolve_colab_exe(
            self.context.as_ref().and_then(|c| c.repo_root.as_deref()),
            &colab_exe,
        );
        if let Some(ctx) = &self.context {
            spec.connect_timeout_secs = ctx
                .local_overrides
                .colab
                .ssh_connect_timeout
                .unwrap_or(ctx.manifest.colab_defaults.ssh_connect_timeout);
            spec.startup_timeout = Duration::from_secs(
                ctx.local_overrides
                    .colab
                    .ssh_startup_timeout
                    .unwrap_or(ctx.manifest.colab_defaults.ssh_startup_timeout),
            );
        }
        Ok(Some(self.colab_tunnel(principal, &spec, cancel).await?))
    }

    pub async fn colab_share(
        &self,
        principal: &Principal,
        session: &str,
        remote_port: u16,
        cancel: CancellationToken,
    ) -> Result<String, ComputeError> {
        require_control(principal)?;
        run_colab_share_cmd(&self.colab, session, remote_port, cancel).await
    }

    pub(crate) fn emit_instance_status(&self, active_url: Option<String>, online: bool) {
        self.events.publish(
            None,
            Sensitivity::Public,
            DomainEvent::InstanceStatusChanged { active_url, online },
        );
    }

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
        Ok(self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabUp,
            label: format!("Start Colab session '{}'", req.session),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::ColabUp(ColabUpJobPayload {
                session: req.session.clone(),
                gpu: req.gpu.clone(),
                drive_root: req.drive_root.clone(),
                remote_comfy_root: req.remote_comfy_root.clone(),
                remote_nvme_models: req.remote_nvme_models.clone(),
                local_port: req.local_port,
                remote_port: req.remote_port,
                key_path: req.key_path.to_string_lossy().into_owned(),
                colab_exe: req.colab_exe.clone(),
                stage_profile: req.stage_profile.clone(),
                stage_include: req.stage_include.clone(),
                stage_drive_loras: req.stage_drive_loras,
                stage_source: req.stage_source.clone(),
                ephemeral: req.ephemeral,
                pin_commits: req.pin_commits,
                ssh_connect_timeout: req.ssh_connect_timeout,
                ssh_startup_timeout: req.ssh_startup_timeout,
                mount_drive: req.mount_drive,
                deploy_comfyui: req.deploy_comfyui,
                open_tunnel: req.open_tunnel,
            }),
            requires_approval: !principal.is_owner() && !req.pre_approved,
        })?)
    }

    pub async fn execute_colab_up_job(
        &self,
        job_id: &JobId,
        req: &ColabUpRequest,
    ) -> Result<TunnelStatus, ComputeError> {
        self.jobs
            .run_job(
                job_id,
                |cancel| self.run_colab_up_steps(job_id, req, cancel),
                |t| {
                    Some(JobResultPayload::ColabUp {
                        session: req.session.clone(),
                        tunnel_active: t.active,
                        online: t.online,
                        url: t.url.clone(),
                    })
                },
                ComputeError::is_cancelled,
                Some("Colab startup cancelled."),
            )
            .await
    }

    pub fn enqueue_colab_sync(
        &self,
        principal: &Principal,
        req: &ColabSyncRequest,
    ) -> Result<JobSnapshot, ComputeError> {
        require_control(principal)?;
        Ok(self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabSync,
            label: format!("Sync Colab workspace ({})", req.session),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::ColabSync(ColabSyncJobPayload {
                session: req.session.clone(),
                ssh_key_path: req
                    .ssh_key_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned()),
                workflows_only: req.workflows_only,
                plugins_only: req.plugins_only,
                restart: req.restart,
            }),
            requires_approval: !principal.is_owner() && !req.pre_approved,
        })?)
    }

    pub async fn execute_colab_sync_job(
        &self,
        job_id: &JobId,
        req: &ColabSyncRequest,
    ) -> Result<(), ComputeError> {
        self.jobs
            .run_job(
                job_id,
                |cancel| async move {
                    let ctx = self.context.as_ref().ok_or_else(|| {
                        ComputeError::Internal("Compute runtime context unavailable".to_owned())
                    })?;
                    let drive_root = ctx
                        .local_overrides
                        .colab
                        .drive_root
                        .clone()
                        .unwrap_or_else(|| ctx.manifest.colab_defaults.drive_root.clone());
                    let remote_comfy_root = ctx
                        .local_overrides
                        .colab
                        .remote_comfy_root
                        .clone()
                        .unwrap_or_else(|| ctx.manifest.colab_defaults.remote_comfy_root.clone());
                    let sync_opts = LiveSyncOptions {
                        session: &req.session,
                        drive_root: &drive_root,
                        remote_comfy_root: &remote_comfy_root,
                        ssh_key_path: req
                            .ssh_key_path
                            .as_ref()
                            .map(|p| p.to_string_lossy().into_owned()),
                        workflows_only: req.workflows_only,
                        plugins_only: req.plugins_only,
                        restart: req.restart,
                    };
                    run_live_sync_steps(
                        &self.colab,
                        ctx,
                        &sync_opts,
                        self.call_opts(job_id, cancel),
                    )
                    .await
                },
                |(workflows, bundled_nodes, restarted)| {
                    Some(JobResultPayload::ColabSync {
                        session: req.session.clone(),
                        workflows: workflows.clone(),
                        bundled_nodes: bundled_nodes.clone(),
                        restarted: *restarted,
                    })
                },
                ComputeError::is_cancelled,
                Some("Colab sync cancelled."),
            )
            .await
            .map(|_| ())
    }

    pub fn enqueue_colab_fetch_models(
        &self,
        principal: &Principal,
        req: &ColabFetchModelsRequest,
    ) -> Result<JobSnapshot, ComputeError> {
        require_control(principal)?;
        let label_target = req
            .session
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("fetch");
        Ok(self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabFetchModels,
            label: format!("Fetch Colab models ({label_target})"),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::ColabFetchModels {
                session: req.session.clone(),
                verify: req.verify,
            },
            requires_approval: !principal.is_owner() && !req.pre_approved,
        })?)
    }

    pub async fn execute_colab_fetch_models_job(
        &self,
        job_id: &JobId,
        req: &ColabFetchModelsRequest,
    ) -> Result<(), ComputeError> {
        self.jobs
            .run_job(
                job_id,
                |cancel| async move {
                    let ctx = self.context.as_ref().ok_or_else(|| {
                        ComputeError::Internal("Compute runtime context unavailable".to_owned())
                    })?;
                    run_fetch_models_pipeline(
                        &self.colab,
                        &self.jobs,
                        ctx,
                        job_id,
                        req.session.as_deref(),
                        req.verify,
                        cancel,
                    )
                    .await
                },
                |(session_used, count)| {
                    Some(JobResultPayload::ColabFetchModels {
                        session: session_used.clone(),
                        model_count: *count,
                    })
                },
                ComputeError::is_cancelled,
                Some("Colab model fetch cancelled."),
            )
            .await
            .map(|_| ())
    }

    async fn run_colab_up_steps(
        &self,
        job_id: &JobId,
        req: &ColabUpRequest,
        cancel: CancellationToken,
    ) -> Result<TunnelStatus, ComputeError> {
        let call_opts = self.call_opts(job_id, cancel.clone());
        ensure_colab_session(
            &self.colab,
            &self.tunnel,
            &self.jobs,
            job_id,
            req,
            call_opts.clone(),
        )
        .await?;
        if req.mount_drive {
            let params = ColabDriveParams {
                session: req.session.clone(),
                drive_root: req.drive_root.clone(),
            };
            if !self
                .colab
                .check_drive(params.clone(), cancel.clone())
                .await?
                .mounted
            {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Mounting Google Drive");
                if !self
                    .colab
                    .mount_drive(params, call_opts.clone())
                    .await?
                    .mounted
                {
                    return Err(ComputeError::Internal(
                        "Google Drive did not mount cleanly".to_owned(),
                    ));
                }
            }
        }
        if req.deploy_comfyui {
            run_colab_deploy_steps(
                &self.colab,
                &self.jobs,
                self.context.as_ref(),
                job_id,
                req,
                call_opts,
            )
            .await?;
        }
        if !req.open_tunnel {
            return Ok(self.tunnel.status().await);
        }
        let host = default_local_comfy_host();
        let _ = self.jobs.append_log(
            job_id,
            "info",
            &format!("Opening SSH tunnel -> http://{host}:{}...", req.local_port),
        );
        let mut spec = SshTunnelSpec::new(&req.session, &req.key_path, req.local_port);
        spec.remote_port = req.remote_port;
        spec.colab_exe = resolve_colab_exe(
            self.context.as_ref().and_then(|c| c.repo_root.as_deref()),
            &req.colab_exe,
        );
        spec.connect_timeout_secs = req.ssh_connect_timeout;
        spec.startup_timeout = Duration::from_secs(req.ssh_startup_timeout);

        let mut status = self
            .tunnel
            .start_tunnel(&spec, Some(&self.colab), cancel.clone())
            .await?;
        persist_tunnel(&self.store, &req.session, req.local_port, req.remote_port)?;
        let url = status
            .url
            .clone()
            .unwrap_or_else(|| format!("http://{host}:{}", req.local_port));
        if !wait_tunnel_comfy_ready(self.colab.network(), &url, TUNNEL_READY_TIMEOUT, &cancel)
            .await?
        {
            let _ = self.tunnel.stop_tunnel().await;
            self.emit_instance_status(Some(url.clone()), false);
            return Err(ComputeError::Internal(format!(
                "SSH tunnel opened at {url}, but ComfyUI did not respond at /system_stats"
            )));
        }
        status.online = true;
        let _ = self
            .jobs
            .append_log(job_id, "info", &format!("ComfyUI ready at {url}"));
        self.emit_instance_status(Some(url), true);
        Ok(status)
    }
}

pub(crate) fn require_read(principal: &Principal) -> Result<(), ComputeError> {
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

pub(crate) fn require_control(principal: &Principal) -> Result<(), ComputeError> {
    if principal.is_owner() || principal.has_capability(AgentCapability::ComputeControl) {
        return Ok(());
    }
    Err(ComputeError::Auth(AuthError::Forbidden(
        "Agent lacks ComputeControl capability".to_owned(),
    )))
}
