use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use workbench_compute::{
    ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest, install_bundled_nodes,
    resolve_colab_exe,
};
use workbench_contracts::{
    ApiError, ColabSyncJobPayload, ColabTrainJobPayload, ColabUpJobPayload, ErrorCode,
    InstanceKind, JobId, JobPayload, JobProgressSnapshot, JobResultPayload, JobSnapshot, JobStatus,
    Principal,
};
use workbench_generation::ComfyTarget;
use workbench_models::DownloadModelRequest;
use workbench_training::ColabStageKind;

use crate::AppServices;

/// Tracks background job execution tasks spawned by HTTP/MCP/core entrypoints so
/// graceful server shutdown cancels and drains in-flight tasks deterministically.
#[derive(Clone)]
pub struct JobDispatcher {
    tasks: Arc<Mutex<JoinSet<()>>>,
    shutdown: CancellationToken,
}

impl JobDispatcher {
    #[must_use]
    pub fn new(shutdown: CancellationToken) -> Self {
        Self {
            tasks: Arc::new(Mutex::new(JoinSet::new())),
            shutdown,
        }
    }

    pub fn spawn<F>(&self, fut: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        if self.shutdown.is_cancelled() {
            return;
        }
        let tasks = Arc::clone(&self.tasks);
        let shutdown = self.shutdown.clone();
        if let Ok(mut set) = tasks.try_lock() {
            if shutdown.is_cancelled() {
                return;
            }
            while set.try_join_next().is_some() {}
            set.spawn(async move {
                tokio::select! {
                    biased;
                    () = shutdown.cancelled() => {}
                    () = fut => {}
                }
            });
        } else {
            tokio::spawn(async move {
                let mut set = tasks.lock().await;
                if shutdown.is_cancelled() {
                    return;
                }
                while set.try_join_next().is_some() {}
                set.spawn(async move {
                    tokio::select! {
                        biased;
                        () = shutdown.cancelled() => {}
                        () = fut => {}
                    }
                });
            });
        }
    }

    pub async fn shutdown(&self) {
        self.shutdown.cancel();
        let mut set = self.tasks.lock().await;
        set.abort_all();
        while set.join_next().await.is_some() {}
    }
}

impl AppServices {
    /// Resolves a target ComfyUI instance and whether it is a managed/local instance.
    pub async fn resolve_comfy_target(
        &self,
        principal: &Principal,
        requested_url: Option<&str>,
    ) -> (ComfyTarget, bool) {
        if let Some(url) = requested_url.map(str::trim).filter(|s| !s.is_empty()) {
            let norm = url.trim_end_matches('/');
            if let Ok(instances) = self.compute.list_instances(principal).await
                && let Some(matched) = instances
                    .into_iter()
                    .find(|inst| inst.url.trim_end_matches('/') == norm)
            {
                let is_local = matched.kind == InstanceKind::Local;
                return (
                    ComfyTarget {
                        url: matched.url,
                        kind: format!("{:?}", matched.kind).to_ascii_lowercase(),
                        name: matched.name,
                    },
                    is_local,
                );
            }
            return (
                ComfyTarget {
                    url: url.to_owned(),
                    kind: "explicit".to_owned(),
                    name: url.to_owned(),
                },
                false,
            );
        }

        if let Ok(Some(active)) = self.compute.active_instance(principal).await {
            let is_local = active.kind == InstanceKind::Local;
            return (
                ComfyTarget {
                    url: active.url,
                    kind: format!("{:?}", active.kind).to_ascii_lowercase(),
                    name: active.name,
                },
                is_local,
            );
        }

        let port = self
            .local_overrides
            .local
            .port
            .unwrap_or(self.manifest.local_defaults.port);
        (
            ComfyTarget {
                url: format!("http://127.0.0.1:{port}"),
                kind: "local".to_owned(),
                name: "Local ComfyUI".to_owned(),
            },
            true,
        )
    }

    /// Resolves a ComfyUI target and enforces the non-Owner local-only restriction
    /// uniformly across HTTP and MCP generation/staging/sync entrypoints.
    pub async fn resolve_agent_scoped_target(
        &self,
        principal: &Principal,
        requested_url: Option<&str>,
    ) -> Result<ComfyTarget, ApiError> {
        let (target, is_local) = self.resolve_comfy_target(principal, requested_url).await;
        if !principal.is_owner() && !is_local {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "Agents may only target a local ComfyUI instance",
            ));
        }
        Ok(target)
    }

    /// Dispatches execution for a `JobStatus::Queued` job (used both on initial enqueue
    /// and after `AwaitingApproval` -> `Queued` approval).
    pub fn spawn_queued_job(self: &Arc<Self>, snap: &JobSnapshot) {
        if snap.status != JobStatus::Queued {
            return;
        }
        let job_id = snap.id.clone();
        let payload = match self.jobs.payload(&job_id) {
            Ok(Some(p)) => p,
            Ok(None) => {
                let _ = self.jobs.fail(
                    &job_id,
                    format!("Queued job kind '{:?}' has no stored payload", snap.kind),
                );
                return;
            }
            Err(err) => {
                let _ = self
                    .jobs
                    .fail(&job_id, format!("Failed loading queued job payload: {err}"));
                return;
            }
        };

        match payload {
            JobPayload::ColabUp(req) => self.spawn_colab_up_from_payload(job_id, req),
            JobPayload::ColabSync(req) => self.spawn_colab_sync_from_payload(job_id, req),
            JobPayload::ColabShare {
                session,
                remote_port,
            } => self.spawn_colab_share(job_id, session, remote_port),
            JobPayload::ColabFetchModels { session, verify } => {
                self.spawn_colab_fetch_models(
                    job_id,
                    ColabFetchModelsRequest {
                        session,
                        verify,
                        pre_approved: true,
                    },
                );
            }
            JobPayload::ModelDownload {
                model_id,
                override_url,
                use_loopback_client,
            } => {
                self.spawn_model_download(
                    job_id,
                    DownloadModelRequest {
                        model_id,
                        pre_approved: true,
                        override_url,
                        use_loopback_client,
                    },
                );
            }
            JobPayload::ColabTrain(req) => self.spawn_colab_train(job_id, req),
            JobPayload::ColabStage { stage, request } => {
                self.spawn_colab_stage(job_id, stage, request);
            }
            JobPayload::LoraWatermarkScan {
                project_name,
                shas,
                threshold,
            } => self.spawn_watermark_scan_from_payload(job_id, &project_name, shas, threshold),
            JobPayload::StudioBatch { batch_id } => self.spawn_studio_batch(job_id, batch_id),
            JobPayload::NsfwScan { sha256s } => self.spawn_nsfw_scan(job_id, sha256s),
            JobPayload::LocalSync => self.spawn_local_sync(job_id),
        }
    }

    pub fn spawn_studio_batch(self: &Arc<Self>, job_id: JobId, batch_id: String) {
        let generation = self.generation.clone();
        self.dispatcher.spawn(async move {
            let _ = generation.execute_batch_job(&job_id, &batch_id).await;
        });
    }

    pub fn spawn_model_download(self: &Arc<Self>, job_id: JobId, req: DownloadModelRequest) {
        let models = self.models.clone();
        self.dispatcher.spawn(async move {
            let _ = models.execute_download_job(&job_id, &req).await;
        });
    }

    pub fn spawn_colab_up(self: &Arc<Self>, job_id: JobId, req: ColabUpRequest) {
        let compute = self.compute.clone();
        self.dispatcher.spawn(async move {
            let _ = compute.execute_colab_up_job(&job_id, &req).await;
        });
    }

    pub fn spawn_colab_sync(self: &Arc<Self>, job_id: JobId, req: ColabSyncRequest) {
        let compute = self.compute.clone();
        self.dispatcher.spawn(async move {
            let _ = compute.execute_colab_sync_job(&job_id, &req).await;
        });
    }

    pub fn spawn_colab_fetch_models(self: &Arc<Self>, job_id: JobId, req: ColabFetchModelsRequest) {
        let compute = self.compute.clone();
        self.dispatcher.spawn(async move {
            let _ = compute.execute_colab_fetch_models_job(&job_id, &req).await;
        });
    }

    pub fn spawn_colab_train(self: &Arc<Self>, job_id: JobId, req: ColabTrainJobPayload) {
        let runner = self.training_runner.clone();
        self.dispatcher.spawn(async move {
            let _ = runner.execute_train_job(&job_id, &req).await;
        });
    }

    pub fn spawn_colab_stage(
        self: &Arc<Self>,
        job_id: JobId,
        stage: ColabStageKind,
        req: ColabTrainJobPayload,
    ) {
        let runner = self.training_runner.clone();
        self.dispatcher.spawn(async move {
            let _ = runner.execute_stage_job(&job_id, stage, &req).await;
        });
    }

    pub fn spawn_nsfw_scan(self: &Arc<Self>, job_id: JobId, sha256s: Vec<String>) {
        let queue = self.nsfw_queue.clone();
        self.dispatcher.spawn(async move {
            let _ = queue.run_scan_job(&job_id, &sha256s).await;
        });
    }

    pub fn spawn_local_sync(self: &Arc<Self>, job_id: JobId) {
        let services = Arc::clone(self);
        self.dispatcher.spawn(async move {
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
                .clone()
                .filter(|s| !s.trim().is_empty())
            else {
                let _ = services
                    .jobs
                    .fail(&job_id, "Local ComfyUI root is not configured");
                return;
            };
            let manifest = services.manifest.clone();
            let target_dir = Path::new(&comfy_root).join("custom_nodes");
            let res = tokio::task::spawn_blocking(move || {
                install_bundled_nodes(&manifest, &repo_root, &target_dir)
            })
            .await;
            match res {
                Ok(Ok(report)) => {
                    let synced_count: usize = report.synced_nodes.values().map(Vec::len).sum();
                    let _ = services.jobs.append_log(
                        &job_id,
                        "info",
                        &format!("Synced {synced_count} bundled node files"),
                    );
                    let _ = services.jobs.complete(
                        &job_id,
                        Some(&JobResultPayload::LocalSync {
                            nodes: report.synced_nodes,
                            file_count: synced_count,
                        }),
                    );
                }
                Ok(Err(err)) => {
                    let _ = services.jobs.fail(&job_id, err.to_string());
                }
                Err(err) => {
                    let _ = services
                        .jobs
                        .fail(&job_id, format!("sync task failed: {err}"));
                }
            }
        });
    }

    pub fn spawn_watermark_scan(
        self: &Arc<Self>,
        job_id: JobId,
        shas: Vec<String>,
        threshold: Option<f64>,
    ) {
        let services = Arc::clone(self);
        self.dispatcher.spawn(async move {
            let Ok((_, cancel)) = services.jobs.mark_running(&job_id) else {
                return;
            };
            let total = shas.len();
            let mut scanned = 0_usize;
            let mut failed = 0_usize;
            for sha in &shas {
                if cancel.is_cancelled() {
                    let _ = services.jobs.mark_cancelled(&job_id, None);
                    return;
                }
                match services
                    .vision
                    .detect_watermarks(&Principal::Owner, sha, threshold, cancel.clone())
                    .await
                {
                    Ok(_) => scanned += 1,
                    Err(err) if err.is_cancelled() => {
                        let _ = services.jobs.mark_cancelled(&job_id, None);
                        return;
                    }
                    Err(_) => failed += 1,
                }
                let _ = services.jobs.update_progress(
                    &job_id,
                    &JobProgressSnapshot::WatermarkScan {
                        scanned,
                        failed,
                        total,
                    },
                );
            }
            let _ = services.jobs.complete(
                &job_id,
                Some(&JobResultPayload::WatermarkScan {
                    scanned,
                    failed,
                    total,
                }),
            );
        });
    }

    fn spawn_colab_up_from_payload(self: &Arc<Self>, job_id: JobId, payload: ColabUpJobPayload) {
        let key_path = if payload.key_path.trim().is_empty() {
            self.resolve_ssh_key_path()
        } else {
            PathBuf::from(payload.key_path)
        };
        let colab_exe = if payload.colab_exe.trim().is_empty() {
            resolve_colab_exe(self.repo_root.as_deref(), "colab")
        } else {
            payload.colab_exe
        };
        let mut req = ColabUpRequest::new(payload.session, key_path);
        req.gpu = payload.gpu;
        req.drive_root = payload.drive_root;
        req.remote_comfy_root = payload.remote_comfy_root;
        req.remote_nvme_models = payload.remote_nvme_models;
        req.local_port = payload.local_port;
        req.remote_port = payload.remote_port;
        req.colab_exe = colab_exe;
        req.stage_profile = payload.stage_profile;
        req.stage_include = payload.stage_include;
        req.stage_drive_loras = payload.stage_drive_loras;
        req.stage_source = payload.stage_source;
        req.ephemeral = payload.ephemeral;
        req.pin_commits = payload.pin_commits;
        req.ssh_connect_timeout = payload.ssh_connect_timeout;
        req.ssh_startup_timeout = payload.ssh_startup_timeout;
        req.mount_drive = payload.mount_drive;
        req.deploy_comfyui = payload.deploy_comfyui;
        req.open_tunnel = payload.open_tunnel;
        req.pre_approved = true;
        self.spawn_colab_up(job_id, req);
    }

    fn spawn_colab_sync_from_payload(
        self: &Arc<Self>,
        job_id: JobId,
        payload: ColabSyncJobPayload,
    ) {
        let key_path = payload.ssh_key_path.map(PathBuf::from).or_else(|| {
            let resolved = self.resolve_ssh_key_path();
            resolved.is_file().then_some(resolved)
        });
        self.spawn_colab_sync(
            job_id,
            ColabSyncRequest {
                session: payload.session,
                ssh_key_path: key_path,
                workflows_only: payload.workflows_only,
                plugins_only: payload.plugins_only,
                restart: payload.restart,
                pre_approved: true,
            },
        );
    }

    fn spawn_colab_share(self: &Arc<Self>, job_id: JobId, session: String, remote_port: u16) {
        let services = Arc::clone(self);
        self.dispatcher.spawn(async move {
            let Ok((_, cancel)) = services.jobs.mark_running(&job_id) else {
                return;
            };
            match services
                .compute
                .colab_share(&Principal::Owner, &session, remote_port, cancel)
                .await
            {
                Ok(url) => {
                    let _ = services.jobs.complete(
                        &job_id,
                        Some(&JobResultPayload::ColabShare {
                            url,
                            session,
                            remote_port,
                        }),
                    );
                }
                Err(err) if err.is_cancelled() => {
                    let _ = services.jobs.mark_cancelled(&job_id, None);
                }
                Err(err) => {
                    let _ = services.jobs.fail(&job_id, err.to_string());
                }
            }
        });
    }

    fn spawn_watermark_scan_from_payload(
        self: &Arc<Self>,
        job_id: JobId,
        project_name: &str,
        explicit_shas: Vec<String>,
        threshold: Option<f64>,
    ) {
        let shas = if !explicit_shas.is_empty() {
            explicit_shas
        } else if !project_name.trim().is_empty() {
            match self
                .training
                .active_item_shas(&Principal::Owner, project_name)
            {
                Ok(items) => items,
                Err(err) => {
                    let _ = self.jobs.fail(&job_id, err.to_string());
                    return;
                }
            }
        } else {
            Vec::new()
        };
        self.spawn_watermark_scan(job_id, shas, threshold);
    }
}
