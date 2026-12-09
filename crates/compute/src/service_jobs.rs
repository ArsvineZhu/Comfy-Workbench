use std::sync::Arc;
use std::time::Duration;

use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    ColabDriveParams, ColabSyncJobPayload, ColabUpJobPayload, JobId, JobKind, JobPayload,
    JobResultPayload, JobSnapshot, Principal, TunnelStatus,
};
use workbench_platform::jobs::EnqueueJobRequest;

use crate::colab::job_prompt_callback;
use crate::colab_jobs::{LiveSyncOptions, run_fetch_models_pipeline, run_live_sync_steps};
use crate::colab_ops::{
    ensure_colab_session, persist_tunnel, resolve_colab_exe, run_colab_deploy_steps,
    wait_tunnel_comfy_ready,
};
use crate::provider::{ColabCallOptions, ColabRemoteOps, ComputeError};
use crate::service::{
    ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest, ComputeService, require_control,
};
use crate::ssh_tunnel::SshTunnelSpec;

const TUNNEL_READY_TIMEOUT: Duration = Duration::from_secs(20);

impl ComputeService {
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
            requires_approval,
        })?;
        Ok(snap)
    }

    pub async fn execute_colab_up_job(
        &self,
        job_id: &JobId,
        req: &ColabUpRequest,
    ) -> Result<TunnelStatus, ComputeError> {
        let (_guard, cancel) = self.jobs.mark_running(job_id)?;
        match self.run_colab_up_steps(job_id, req, cancel).await {
            Ok(tunnel_status) => {
                let _ = self.jobs.complete(
                    job_id,
                    Some(&JobResultPayload::ColabUp {
                        session: req.session.clone(),
                        tunnel_active: tunnel_status.active,
                        online: tunnel_status.online,
                        url: tunnel_status.url.clone(),
                    }),
                );
                Ok(tunnel_status)
            }
            Err(err) if err.is_cancelled() => {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Colab startup cancelled.");
                let _ = self.jobs.mark_cancelled(job_id, None);
                Err(ComputeError::Cancelled)
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(err)
            }
        }
    }

    pub fn enqueue_colab_sync(
        &self,
        principal: &Principal,
        req: &ColabSyncRequest,
    ) -> Result<JobSnapshot, ComputeError> {
        require_control(principal)?;
        let requires_approval = !principal.is_owner() && !req.pre_approved;
        let snap = self.jobs.enqueue(EnqueueJobRequest {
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
            requires_approval,
        })?;
        Ok(snap)
    }

    pub async fn execute_colab_sync_job(
        &self,
        job_id: &JobId,
        req: &ColabSyncRequest,
    ) -> Result<(), ComputeError> {
        let (_guard, cancel) = self.jobs.mark_running(job_id)?;
        let Some(ctx) = self.context.as_ref() else {
            let err = ComputeError::Internal("Compute runtime context unavailable".to_owned());
            let _ = self.jobs.fail(job_id, err.to_string());
            return Err(err);
        };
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
        let jobs_log = self.jobs.clone();
        let jid_log = job_id.clone();
        let call_opts = ColabCallOptions {
            cancel,
            on_prompt: Some(job_prompt_callback(self.jobs.clone(), job_id.clone())),
            on_log: Some(Arc::new(move |msg| {
                let _ = jobs_log.append_log(&jid_log, "info", &msg);
            })),
        };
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
        match run_live_sync_steps(&self.colab, ctx, &sync_opts, call_opts).await {
            Ok((workflows, bundled_counts, restarted)) => {
                let _ = self.jobs.complete(
                    job_id,
                    Some(&JobResultPayload::ColabSync {
                        session: req.session.clone(),
                        workflows,
                        bundled_nodes: bundled_counts,
                        restarted,
                    }),
                );
                Ok(())
            }
            Err(err) if err.is_cancelled() => {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Colab sync cancelled.");
                let _ = self.jobs.mark_cancelled(job_id, None);
                Err(ComputeError::Cancelled)
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(err)
            }
        }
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
        let requires_approval = !principal.is_owner() && !req.pre_approved;
        let snap = self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabFetchModels,
            label: format!("Fetch Colab models ({label_target})"),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::ColabFetchModels {
                session: req.session.clone(),
                verify: req.verify,
            },
            requires_approval,
        })?;
        Ok(snap)
    }

    pub async fn execute_colab_fetch_models_job(
        &self,
        job_id: &JobId,
        req: &ColabFetchModelsRequest,
    ) -> Result<(), ComputeError> {
        let Some(ctx) = self.context.as_ref() else {
            let err = ComputeError::Internal("Compute runtime context unavailable".to_owned());
            let _ = self.jobs.fail(job_id, err.to_string());
            return Err(err);
        };
        match run_fetch_models_pipeline(
            &self.colab,
            &self.jobs,
            ctx,
            job_id,
            req.session.as_deref(),
            req.verify,
        )
        .await
        {
            Ok((session_used, count)) => {
                let _ = self.jobs.complete(
                    job_id,
                    Some(&JobResultPayload::ColabFetchModels {
                        session: session_used,
                        model_count: count,
                    }),
                );
                Ok(())
            }
            Err(err) if err.is_cancelled() => {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Colab model fetch cancelled.");
                let _ = self.jobs.mark_cancelled(job_id, None);
                Err(ComputeError::Cancelled)
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(err)
            }
        }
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
                let mounted = self
                    .colab
                    .mount_drive(drive_params, call_opts.clone())
                    .await?;
                if !mounted.mounted {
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

        let _ = self.jobs.append_log(
            job_id,
            "info",
            &format!(
                "Opening SSH tunnel -> http://127.0.0.1:{}...",
                req.local_port
            ),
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
            .unwrap_or_else(|| format!("http://127.0.0.1:{}", req.local_port));
        let ready =
            wait_tunnel_comfy_ready(self.colab.network(), &url, TUNNEL_READY_TIMEOUT, &cancel)
                .await?;
        if !ready {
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
