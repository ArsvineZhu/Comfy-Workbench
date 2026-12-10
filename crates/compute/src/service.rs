use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use workbench_auth::AuthError;
use workbench_contracts::{
    AgentCapability, ColabAuthCompleteParams, ColabAuthStartResult, ColabAuthState, ColabOkResult,
    ColabSessionStopParams, ColabSessionStopResult, ComputeStatusSummary, DomainEvent,
    InstanceDescriptor, InstanceKind, Principal, Sensitivity, TunnelStatus,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::store::StudioStore;

use crate::colab::ColabProvider;
use crate::colab_ops::{
    ColabRuntimeContext, build_local_config_summary, merge_untracked_colab_sessions,
    persist_tunnel, resolve_colab_exe, run_colab_share_cmd, to_colab_usage_summary,
    wait_tunnel_comfy_ready,
};
use crate::external::ExternalComfyProvider;
use crate::local::LocalProvider;
use crate::provider::{ColabRemoteOps, ComputeError, ComputeProvider};
use crate::ssh_tunnel::{SshTunnelManager, SshTunnelSpec};
use crate::stage_catalog::build_stage_catalog;
use crate::state::{
    clear_active_url, clear_last_colab_tunnel, load_active_url, load_last_colab_tunnel,
    save_active_url,
};

const STATUS_RPC_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
#[allow(clippy::struct_excessive_bools)]
pub struct ColabUpRequest {
    pub session: String,
    pub gpu: Option<String>,
    pub drive_root: String,
    pub remote_comfy_root: String,
    pub remote_nvme_models: String,
    pub local_port: u16,
    pub remote_port: u16,
    pub key_path: PathBuf,
    pub colab_exe: String,
    pub stage_profile: Option<String>,
    pub stage_include: Vec<String>,
    pub stage_drive_loras: bool,
    pub stage_source: Option<String>,
    pub ephemeral: bool,
    pub pin_commits: bool,
    pub ssh_connect_timeout: u64,
    pub ssh_startup_timeout: u64,
    pub mount_drive: bool,
    pub deploy_comfyui: bool,
    pub open_tunnel: bool,
    pub pre_approved: bool,
}

impl ColabUpRequest {
    pub fn new(session: impl Into<String>, key_path: impl Into<PathBuf>) -> Self {
        Self {
            session: session.into(),
            gpu: Some("L4".to_owned()),
            drive_root: "/content/drive/MyDrive/ComfyUI_Cloud".to_owned(),
            remote_comfy_root: "/content/ComfyUI".to_owned(),
            remote_nvme_models: "/content/models_nvme".to_owned(),
            local_port: 8188,
            remote_port: 8188,
            key_path: key_path.into(),
            colab_exe: "colab".to_owned(),
            stage_profile: None,
            stage_include: Vec::new(),
            stage_drive_loras: true,
            stage_source: None,
            ephemeral: false,
            pin_commits: true,
            ssh_connect_timeout: 90,
            ssh_startup_timeout: 120,
            mount_drive: true,
            deploy_comfyui: true,
            open_tunnel: true,
            pre_approved: false,
        }
    }
}

#[derive(Debug, Clone)]
#[allow(clippy::struct_excessive_bools)]
pub struct ColabSyncRequest {
    pub session: String,
    pub ssh_key_path: Option<PathBuf>,
    pub workflows_only: bool,
    pub plugins_only: bool,
    pub restart: bool,
    pub pre_approved: bool,
}

#[derive(Debug, Clone)]
pub struct ColabFetchModelsRequest {
    pub session: Option<String>,
    pub verify: bool,
    pub pre_approved: bool,
}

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
        let mut all = Vec::new();
        all.extend(local_res?);
        all.extend(colab_res?);
        all.extend(ext_res?);
        Ok(all)
    }

    fn select_active_instance(
        &self,
        instances: &[InstanceDescriptor],
    ) -> Result<Option<InstanceDescriptor>, ComputeError> {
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
        Ok(instances.first().cloned())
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
        self.emit_instance_status(Some(found.url.clone()), found.online);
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
            async { tokio::join!(self.tunnel.status(), self.local.is_managed_running(),) },
            tokio::time::timeout(
                STATUS_RPC_TIMEOUT,
                self.colab.auth_status(CancellationToken::new()),
            ),
        );
        let colab_auth = auth_res.ok().and_then(Result::ok).unwrap_or_default();

        let (colab_usage, colab_usage_error) = if colab_auth.authenticated {
            let (usage_res, sessions_res) = tokio::join!(
                tokio::time::timeout(
                    STATUS_RPC_TIMEOUT,
                    self.colab.usage(CancellationToken::new()),
                ),
                tokio::time::timeout(
                    STATUS_RPC_TIMEOUT,
                    self.colab.list_sessions(CancellationToken::new()),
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
            let fallback_manifest = ColabRuntimeContext::fallback_manifest()?;
            let fallback_overrides = workbench_platform::config::LocalOverrides::default();
            build_stage_catalog(&fallback_manifest, &fallback_overrides)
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
        let clean_session = session
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let clean_endpoint = endpoint
            .map(|e| e.trim().to_owned())
            .filter(|e| !e.is_empty());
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
