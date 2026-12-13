use std::collections::BTreeSet;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use workbench_compute::{
    ColabFetchModelsRequest, ColabSyncRequest, ColabUpRequest, LogCallback, install_bundled_nodes,
    resolve_colab_exe,
};
use workbench_contracts::{
    ColabSyncJobPayload, ColabTrainJobPayload, ColabUpJobPayload, JobId, JobPayload,
    JobProgressSnapshot, JobResultPayload, JobSnapshot, JobStatus, Principal, TagProjectResponse,
    VisionAnalyzeRequest, VisionComputeMode,
};
use workbench_models::DownloadModelRequest;
use workbench_platform::jobs::JobScheduler;
use workbench_platform::telemetry::{TraceContext, current_trace_context, with_trace_context};
use workbench_training::ColabStageKind;
use workbench_vision::{
    MODEL_PIXAI_CONFIG, MODEL_PIXAI_ONNX, MODEL_WATERMARK_DETECTOR, VisionService,
};

use crate::AppServices;

/// Tracks background job execution tasks spawned by HTTP/MCP/core entrypoints.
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

    pub fn spawn<F: Future<Output = ()> + Send + 'static>(&self, fut: F) {
        if self.shutdown.is_cancelled() {
            return;
        }
        let ctx = current_trace_context().map_or_else(TraceContext::default, |c| c.child_span());
        let (tasks, shutdown) = (Arc::clone(&self.tasks), self.shutdown.clone());
        let traced = with_trace_context(ctx, async move {
            tokio::select! { biased; () = shutdown.cancelled() => {} () = fut => {} }
        });
        let push = |set: &mut JoinSet<()>| {
            while set.try_join_next().is_some() {}
            set.spawn(traced);
        };
        if let Ok(mut set) = tasks.try_lock() {
            if !self.shutdown.is_cancelled() {
                push(&mut set);
            }
        } else {
            let shut = self.shutdown.clone();
            tokio::spawn(async move {
                let mut set = tasks.lock().await;
                if !shut.is_cancelled() {
                    push(&mut set);
                }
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

macro_rules! spawn_domain_job {
    ($fn_name:ident ($field:ident . $method:ident, $arg:ident : $arg_ty:ty)) => {
        pub fn $fn_name(self: &Arc<Self>, job_id: JobId, $arg: $arg_ty) {
            let svc = self.$field.clone();
            self.dispatcher.spawn(async move {
                let _ = svc.$method(&job_id, &$arg).await;
            });
        }
    };
}

impl AppServices {
    pub fn spawn_queued_job(self: &Arc<Self>, snap: &JobSnapshot) {
        if snap.status != JobStatus::Queued {
            return;
        }
        let id = snap.id.clone();
        let payload = match self.jobs.payload(&id) {
            Ok(Some(p)) => p,
            Ok(None) => {
                let _ = self.jobs.fail(
                    &id,
                    format!("Queued job kind '{:?}' has no stored payload", snap.kind),
                );
                return;
            }
            Err(e) => {
                let _ = self
                    .jobs
                    .fail(&id, format!("Failed loading queued job payload: {e}"));
                return;
            }
        };
        match payload {
            JobPayload::ColabUp(r) => self.spawn_colab_up_from_payload(id, r),
            JobPayload::ColabSync(r) => self.spawn_colab_sync_from_payload(id, r),
            JobPayload::ColabShare {
                session: s,
                remote_port: p,
            } => self.spawn_colab_share(id, s, p),
            JobPayload::ColabFetchModels { session, verify } => self.spawn_colab_fetch_models(
                id,
                ColabFetchModelsRequest {
                    session,
                    verify,
                    pre_approved: true,
                },
            ),
            JobPayload::ModelDownload {
                model_id,
                override_url,
                use_loopback_client,
            } => {
                self.spawn_model_download(
                    id,
                    DownloadModelRequest {
                        model_id,
                        pre_approved: true,
                        override_url,
                        use_loopback_client,
                    },
                );
            }
            JobPayload::ColabTrain(r) => self.spawn_colab_train(id, r),
            JobPayload::ColabStage {
                stage: s,
                request: r,
            } => self.spawn_colab_stage(id, s, r),
            JobPayload::LoraTag {
                project_name: p,
                force: f,
                compute_mode: m,
                raw_threshold: t,
            } => self.spawn_lora_tag(id, p, f, m, t),
            JobPayload::LoraWatermarkScan {
                project_name: p,
                shas: s,
                threshold: t,
            } => self.spawn_watermark_scan_from_payload(id, &p, s, t),
            JobPayload::StudioBatch { batch_id: b } => self.spawn_studio_batch(id, b),
            JobPayload::NsfwScan { sha256s: s } => self.spawn_nsfw_scan(id, s),
            JobPayload::LocalSync => self.spawn_local_sync(id),
        }
    }

    spawn_domain_job!(spawn_studio_batch(generation.execute_batch_job, batch_id: String));
    spawn_domain_job!(spawn_model_download(models.execute_download_job, req: DownloadModelRequest));
    spawn_domain_job!(spawn_colab_up(compute.execute_colab_up_job, req: ColabUpRequest));
    spawn_domain_job!(spawn_colab_sync(compute.execute_colab_sync_job, req: ColabSyncRequest));
    spawn_domain_job!(spawn_colab_fetch_models(compute.execute_colab_fetch_models_job, req: ColabFetchModelsRequest));
    spawn_domain_job!(spawn_colab_train(training_runner.execute_train_job, req: ColabTrainJobPayload));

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
        let s = Arc::clone(self);
        self.dispatcher.spawn(async move {
            let Ok((_, _)) = s.jobs.mark_running(&job_id) else {
                return;
            };
            let Some(repo) = s.repo_root.clone() else {
                let _ = s
                    .jobs
                    .fail(&job_id, "Repository root unavailable for bundled node sync");
                return;
            };
            let Some(comfy) = s
                .local_overrides
                .local
                .comfy_root
                .clone()
                .filter(|x| !x.trim().is_empty())
            else {
                let _ = s.jobs.fail(&job_id, "Local ComfyUI root is not configured");
                return;
            };
            let (manifest, target) = (s.manifest.clone(), Path::new(&comfy).join("custom_nodes"));
            match tokio::task::spawn_blocking(move || {
                install_bundled_nodes(&manifest, &repo, &target)
            })
            .await
            {
                Ok(Ok(rep)) => {
                    let n: usize = rep.synced_nodes.values().map(Vec::len).sum();
                    let _ = s.jobs.append_log(
                        &job_id,
                        "info",
                        &format!("Synced {n} bundled node files"),
                    );
                    let _ = s.jobs.complete(
                        &job_id,
                        Some(&JobResultPayload::LocalSync {
                            nodes: rep.synced_nodes,
                            file_count: n,
                        }),
                    );
                }
                Ok(Err(e)) => {
                    let _ = s.jobs.fail(&job_id, e.to_string());
                }
                Err(e) => {
                    let _ = s.jobs.fail(&job_id, format!("sync task failed: {e}"));
                }
            }
        });
    }

    fn spawn_colab_up_from_payload(self: &Arc<Self>, job_id: JobId, p: ColabUpJobPayload) {
        let key_path = if p.key_path.trim().is_empty() {
            self.compute.resolve_ssh_key_path(&self.data_dir)
        } else {
            PathBuf::from(p.key_path)
        };
        let colab_exe = if p.colab_exe.trim().is_empty() {
            resolve_colab_exe(self.repo_root.as_deref(), "colab")
        } else {
            p.colab_exe
        };
        let mut req = ColabUpRequest::new(p.session, key_path);
        req.gpu = p.gpu;
        req.drive_root = p.drive_root;
        req.remote_comfy_root = p.remote_comfy_root;
        req.remote_nvme_models = p.remote_nvme_models;
        req.local_port = p.local_port;
        req.remote_port = p.remote_port;
        req.colab_exe = colab_exe;
        req.stage_profile = p.stage_profile;
        req.stage_include = p.stage_include;
        req.stage_drive_loras = p.stage_drive_loras;
        req.stage_source = p.stage_source;
        req.ephemeral = p.ephemeral;
        req.pin_commits = p.pin_commits;
        req.ssh_connect_timeout = p.ssh_connect_timeout;
        req.ssh_startup_timeout = p.ssh_startup_timeout;
        req.mount_drive = p.mount_drive;
        req.deploy_comfyui = p.deploy_comfyui;
        req.open_tunnel = p.open_tunnel;
        req.pre_approved = true;
        self.spawn_colab_up(job_id, req);
    }

    fn spawn_colab_sync_from_payload(self: &Arc<Self>, job_id: JobId, p: ColabSyncJobPayload) {
        let ssh_key_path = p.ssh_key_path.map(PathBuf::from).or_else(|| {
            let r = self.compute.resolve_ssh_key_path(&self.data_dir);
            r.is_file().then_some(r)
        });
        self.spawn_colab_sync(
            job_id,
            ColabSyncRequest {
                session: p.session,
                ssh_key_path,
                workflows_only: p.workflows_only,
                plugins_only: p.plugins_only,
                restart: p.restart,
                pre_approved: true,
            },
        );
    }

    fn spawn_colab_share(self: &Arc<Self>, job_id: JobId, session: String, remote_port: u16) {
        let s = Arc::clone(self);
        self.dispatcher.spawn(async move {
            let Ok((_, cancel)) = s.jobs.mark_running(&job_id) else {
                return;
            };
            match s
                .compute
                .colab_share(&Principal::Owner, &session, remote_port, cancel)
                .await
            {
                Ok(url) => {
                    let _ = s.jobs.complete(
                        &job_id,
                        Some(&JobResultPayload::ColabShare {
                            url,
                            session,
                            remote_port,
                        }),
                    );
                }
                Err(e) if e.is_cancelled() => {
                    let _ = s.jobs.mark_cancelled(&job_id, None);
                }
                Err(e) => {
                    let _ = s.jobs.fail(&job_id, e.to_string());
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

    pub fn spawn_lora_tag(
        self: &Arc<Self>,
        job_id: JobId,
        project_name: String,
        force: bool,
        mode: VisionComputeMode,
        raw_threshold: Option<f64>,
    ) {
        let s = Arc::clone(self);
        self.dispatcher.spawn(async move {
            s.run_lora_tag(job_id, project_name, force, mode, raw_threshold)
                .await;
        });
    }

    pub fn spawn_watermark_scan(
        self: &Arc<Self>,
        job_id: JobId,
        shas: Vec<String>,
        threshold: Option<f64>,
    ) {
        let s = Arc::clone(self);
        self.dispatcher.spawn(async move {
            s.run_watermark_scan(job_id, shas, threshold).await;
        });
    }

    async fn run_watermark_scan(
        self: &Arc<Self>,
        job_id: JobId,
        shas: Vec<String>,
        threshold: Option<f64>,
    ) {
        let Ok((_, cancel)) = self.jobs.mark_running(&job_id) else {
            return;
        };
        let run = JobRun {
            jobs: &self.jobs,
            id: &job_id,
            cancel: &cancel,
        };
        let total = shas.len();
        run.progress(&JobProgressSnapshot::WatermarkScan {
            scanned: 0,
            failed: 0,
            total,
        });
        run.log("info", &format!("Watermark scan started: {total} asset(s)"));
        if total > 0
            && run
                .ensure_models(&self.vision, &[MODEL_WATERMARK_DETECTOR])
                .await
                .is_err()
        {
            return;
        }
        let Ok((scanned, failed)) = run
            .run_sha_batch(
                "Watermark scan",
                total,
                &shas,
                |sha| {
                    let (v, c) = (self.vision.clone(), cancel.clone());
                    async move {
                        v.detect_watermarks(&Principal::Owner, sha, threshold, c)
                            .await
                            .map(|_| ())
                            .map_err(|e| (e.is_cancelled(), e.to_string()))
                    }
                },
                |ok, bad| {
                    run.progress(&JobProgressSnapshot::WatermarkScan {
                        scanned: ok,
                        failed: bad,
                        total,
                    });
                    run.log("info", &format!("Watermark scan {}/{total}", ok + bad));
                },
            )
            .await
        else {
            return;
        };
        run.log(
            "info",
            &format!("Watermark scan finished: scanned={scanned}, failed={failed}"),
        );
        run.complete(Some(&JobResultPayload::WatermarkScan {
            scanned,
            failed,
            total,
        }));
    }

    async fn run_lora_tag(
        self: &Arc<Self>,
        job_id: JobId,
        project_name: String,
        force: bool,
        mode: VisionComputeMode,
        raw_threshold: Option<f64>,
    ) {
        let Ok((_, cancel)) = self.jobs.mark_running(&job_id) else {
            return;
        };
        let run = JobRun {
            jobs: &self.jobs,
            id: &job_id,
            cancel: &cancel,
        };
        let detail = match self
            .training
            .get_project_detail(&Principal::Owner, &project_name, false)
        {
            Ok(d) => d,
            Err(e) => {
                let _ = self.jobs.fail(&job_id, e.to_string());
                return;
            }
        };
        let (mut cached_hits, mut pending) = (0_usize, Vec::new());
        for item in detail.items.iter().filter(|i| !i.excluded) {
            if !force
                && self
                    .vision
                    .effective_tags(&Principal::Owner, &item.sha256)
                    .is_ok_and(|e| !e.tags.is_empty())
            {
                cached_hits += 1;
            } else {
                pending.push(item.sha256.clone());
            }
        }
        let (total, mut newly_tagged, mut failed) = (pending.len(), 0_usize, 0_usize);
        let backend = match mode {
            VisionComputeMode::Auto => "auto",
            VisionComputeMode::Cloud => "cloud",
            VisionComputeMode::Local => "local",
        };
        run.progress(&JobProgressSnapshot::LoraTag {
            current: 0,
            total,
            newly_tagged: 0,
            cached_hits,
            failed: 0,
            backend: backend.to_owned(),
        });
        run.log("info", &format!("LoRA auto-tag '{project_name}': {total} pending, {cached_hits} cached (mode={mode:?})"));

        let mut cloud_tagged = BTreeSet::new();
        if !pending.is_empty() && mode != VisionComputeMode::Local {
            let Ok(tagged) = self
                .lora_tag_cloud(
                    &run,
                    &pending,
                    raw_threshold,
                    mode,
                    &mut newly_tagged,
                    (cached_hits, total),
                )
                .await
            else {
                return;
            };
            cloud_tagged = tagged;
        }
        let remaining: Vec<String> = pending
            .into_iter()
            .filter(|s| !cloud_tagged.contains(s))
            .collect();
        if !remaining.is_empty() {
            let Ok((ok, bad)) = self
                .lora_tag_local(
                    &run,
                    &remaining,
                    raw_threshold,
                    newly_tagged,
                    (cached_hits, total),
                )
                .await
            else {
                return;
            };
            (newly_tagged, failed) = (ok, bad);
        }
        run.log("info", &format!("LoRA auto-tag finished: newlyTagged={newly_tagged}, cached={cached_hits}, failed={failed}"));
        run.complete(Some(&JobResultPayload::LoraTag(TagProjectResponse {
            newly_tagged,
            cached_hits,
            failed,
        })));
    }

    async fn lora_tag_local(
        &self,
        run: &JobRun<'_>,
        remaining: &[String],
        raw_threshold: Option<f64>,
        base: usize,
        (cached_hits, total): (usize, usize),
    ) -> Result<(usize, usize), ()> {
        run.ensure_models(&self.vision, &[MODEL_PIXAI_ONNX, MODEL_PIXAI_CONFIG])
            .await?;
        let req = VisionAnalyzeRequest {
            tag: true,
            palette: false,
            character_colors: false,
            watermarks: false,
            use_subject_mask: false,
            compute_mode: VisionComputeMode::Local,
            raw_threshold,
            color_count: None,
            watermark_threshold: None,
        };
        let (ok, bad) = run
            .run_sha_batch(
                "LoRA auto-tag",
                total,
                remaining,
                |sha| {
                    let (v, r, c) = (self.vision.clone(), req.clone(), run.cancel.clone());
                    async move {
                        v.analyze_asset(&Principal::Owner, sha, &r, c)
                            .await
                            .map(|_| ())
                            .map_err(|e| (e.is_cancelled(), e.to_string()))
                    }
                },
                |ok, bad| {
                    let nt = base + ok;
                    run.progress(&JobProgressSnapshot::LoraTag {
                        current: nt + bad,
                        total,
                        newly_tagged: nt,
                        cached_hits,
                        failed: bad,
                        backend: "local".to_owned(),
                    });
                    run.log(
                        "info",
                        &format!("Local tagged {}/{total} (ok={nt}, failed={bad})", nt + bad),
                    );
                },
            )
            .await?;
        Ok((base + ok, bad))
    }

    async fn lora_tag_cloud(
        &self,
        run: &JobRun<'_>,
        pending: &[String],
        raw_threshold: Option<f64>,
        mode: VisionComputeMode,
        newly_tagged: &mut usize,
        (cached_hits, total): (usize, usize),
    ) -> Result<BTreeSet<String>, ()> {
        let (jobs_log, jid) = (self.jobs.clone(), run.id.clone());
        let log_cb: LogCallback = Arc::new(move |msg: String| {
            let _ = jobs_log.append_log(&jid, "info", &msg);
        });
        match self
            .vision
            .tag_assets_cloud_batch(
                &Principal::Owner,
                pending,
                raw_threshold,
                mode,
                Some(log_cb),
                run.cancel.clone(),
            )
            .await
        {
            Ok((session, tagged, fallback)) => {
                *newly_tagged += tagged.len();
                if !tagged.is_empty() {
                    run.log(
                        "info",
                        &format!(
                            "Colab GPU ({}) tagged {}/{total} asset(s)",
                            session.as_deref().unwrap_or("colab"),
                            tagged.len()
                        ),
                    );
                    run.progress(&JobProgressSnapshot::LoraTag {
                        current: *newly_tagged,
                        total,
                        newly_tagged: *newly_tagged,
                        cached_hits,
                        failed: 0,
                        backend: "cloud".to_owned(),
                    });
                }
                if let Some(r) = fallback {
                    run.log(
                        "warn",
                        &format!("Colab unavailable ({r}); falling back to local GPU/CPU"),
                    );
                }
                Ok(tagged)
            }
            Err(e) if e.is_cancelled() || run.cancel.is_cancelled() => {
                run.cancelled();
                Err(())
            }
            Err(e) => {
                run.fail_with_log(&e.to_string());
                Err(())
            }
        }
    }
}

struct JobRun<'a> {
    jobs: &'a JobScheduler,
    id: &'a JobId,
    cancel: &'a CancellationToken,
}

impl JobRun<'_> {
    fn log(&self, level: &str, msg: &str) {
        let _ = self.jobs.append_log(self.id, level, msg);
    }
    fn progress(&self, snap: &JobProgressSnapshot) {
        let _ = self.jobs.update_progress(self.id, snap);
    }
    fn cancelled(&self) {
        let _ = self.jobs.mark_cancelled(self.id, None);
    }
    fn complete(&self, res: Option<&JobResultPayload>) {
        let _ = self.jobs.complete(self.id, res);
    }
    fn fail_with_log(&self, msg: &str) {
        self.log("error", msg);
        let _ = self.jobs.fail(self.id, msg.to_owned());
    }

    async fn ensure_models(&self, vision: &VisionService, model_ids: &[&str]) -> Result<(), ()> {
        for &id in model_ids {
            if let Err(err) = vision.ensure_model_path(id, self.cancel.clone()).await {
                if err.is_cancelled() || self.cancel.is_cancelled() {
                    self.cancelled();
                } else {
                    self.fail_with_log(&format!("Model '{id}' unavailable: {err}"));
                }
                return Err(());
            }
        }
        Ok(())
    }

    async fn run_sha_batch<'a, F, Fut, P>(
        &self,
        label: &str,
        total: usize,
        shas: &'a [String],
        mut op: F,
        mut on_step: P,
    ) -> Result<(usize, usize), ()>
    where
        F: FnMut(&'a str) -> Fut,
        Fut: Future<Output = Result<(), (bool, String)>>,
        P: FnMut(usize, usize),
    {
        let (mut ok, mut failed, mut first_error) = (0_usize, 0_usize, None::<String>);
        for sha in shas {
            if self.cancel.is_cancelled() {
                self.cancelled();
                return Err(());
            }
            match op(sha).await {
                Ok(()) => ok += 1,
                Err((true, _)) => {
                    self.cancelled();
                    return Err(());
                }
                Err((false, msg)) => {
                    failed += 1;
                    first_error.get_or_insert_with(|| msg.clone());
                    self.log(
                        "warn",
                        &format!("{label} failed for {}: {msg}", &sha[..12.min(sha.len())]),
                    );
                }
            }
            on_step(ok, failed);
        }
        if total > 0 && ok == 0 && failed > 0 {
            let reason = first_error.unwrap_or_else(|| "all assets failed".to_owned());
            self.fail_with_log(&format!(
                "{label} failed for all {failed}/{total} assets: {reason}"
            ));
            return Err(());
        }
        Ok((ok, failed))
    }
}
