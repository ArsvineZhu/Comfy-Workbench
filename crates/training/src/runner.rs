use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_compute::remote_scripts::resolve_model_url;
use workbench_compute::{ColabCallOptions, ColabRemoteOps, LogCallback, job_prompt_callback};
pub use workbench_contracts::ColabTrainJobPayload as ColabTrainRequest;
pub use workbench_contracts::ColabTrainOutcome;
use workbench_contracts::{
    AccessLevel, ColabDriveParams, ColabExecParams, ColabKernelStartBgParams,
    ColabSessionCreateParams, ColabTrainPayload, ColabUploadChunkedParams, JobId, JobKind,
    JobPayload, JobProgressSnapshot, JobResultPayload, JobSnapshot, Principal, ResourceKind,
    ResourceRef,
};
use workbench_platform::config::{LocalOverrides, Manifest};
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::secrets::SecretStore;

use crate::error::TrainingError;
use crate::prepare::build_dataset_tar_gz;
use crate::project::TrainingService;
use crate::remote_scripts::{
    DEFAULT_DRIVE_ROOT, KernelTrainLaunchSpec, build_deploy_lora_script,
    build_extract_dataset_script, build_kernel_train_code, build_probe_script,
    build_setup_train_env_script, default_lora_root, parse_marker_json,
};
use crate::runner_stages::poll_detached_training;
use crate::train_plan::BuiltTrainPlan;

#[derive(Debug, Default, Clone)]
pub(crate) struct RuntimeProbeInfo {
    pub venv_ready: bool,
    pub sd_scripts_ready: bool,
    pub vram_total_mib: Option<u32>,
    pub base_model_path: Option<String>,
}

pub(crate) fn job_log_callback(jobs: JobScheduler, job_id: JobId) -> LogCallback {
    Arc::new(move |msg: String| {
        let trimmed = msg.trim();
        if !trimmed.is_empty() {
            let _ = jobs.append_log(&job_id, "info", trimmed);
        }
    })
}

pub(crate) fn resolve_roots(drive_root: Option<&str>, lora_root: Option<&str>) -> (String, String) {
    let drv = drive_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_DRIVE_ROOT)
        .to_owned();
    let lr = lora_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(|| default_lora_root(&drv), ToOwned::to_owned);
    (drv, lr)
}

#[must_use]
pub fn resolve_colab_drive_root(
    explicit: Option<String>,
    local_overrides: &LocalOverrides,
    manifest: &Manifest,
) -> String {
    explicit
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            local_overrides
                .colab
                .drive_root
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| manifest.colab_defaults.drive_root.clone())
}

#[must_use]
pub fn build_colab_train_request(
    name: String,
    body: ColabTrainPayload,
    local_overrides: &LocalOverrides,
    manifest: &Manifest,
) -> ColabTrainRequest {
    let gpu = body
        .gpu
        .or_else(|| local_overrides.colab.gpu.clone())
        .unwrap_or_else(|| manifest.colab_defaults.gpu.clone());
    let drive_root = resolve_colab_drive_root(body.drive_root, local_overrides, manifest);
    let lora_root = body
        .lora_root
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_lora_root(&drive_root));
    ColabTrainRequest {
        project_name: name,
        session: body.session,
        gpu,
        preset: body.preset,
        resume: body.resume,
        target_steps: body.target_steps,
        auto_deploy: body.auto_deploy,
        drive_root: Some(drive_root),
        lora_root: Some(lora_root),
        allow_untagged: body.allow_untagged,
        checkpoint_name: body.checkpoint_name,
    }
}

pub(crate) async fn exec_simple(
    colab: &Arc<dyn ColabRemoteOps>,
    session: &str,
    script: String,
    timeout_s: f64,
    max_retries: u32,
    stream: bool,
    opts: ColabCallOptions,
) -> Result<workbench_contracts::ColabExecResult, TrainingError> {
    Ok(colab
        .exec_script(
            ColabExecParams {
                session: session.to_owned(),
                script,
                timeout_s: Some(timeout_s),
                env: None,
                max_retries: Some(max_retries),
                stream: Some(stream),
            },
            opts,
        )
        .await?)
}

pub(crate) async fn run_setup_train_env(
    colab: &Arc<dyn ColabRemoteOps>,
    session: &str,
    opts: ColabCallOptions,
) -> Result<(), TrainingError> {
    let res = exec_simple(
        colab,
        session,
        build_setup_train_env_script(),
        600.0,
        1,
        true,
        opts,
    )
    .await?;
    if res.exit_code != 0 {
        return Err(TrainingError::Internal(format!(
            "Training environment setup failed (exit {}): {}",
            res.exit_code, res.output
        )));
    }
    Ok(())
}

pub(crate) struct StageCtx<'a> {
    pub job_id: &'a JobId,
    pub session: &'a str,
    pub project: &'a str,
    pub drive_root: &'a str,
    pub lora_root: &'a str,
    pub req: &'a ColabTrainRequest,
    pub cancel: &'a CancellationToken,
    pub opts: &'a ColabCallOptions,
}

#[derive(Clone)]
pub struct ColabTrainingRunner {
    pub(crate) training: TrainingService,
    pub(crate) jobs: JobScheduler,
    pub(crate) colab: Arc<dyn ColabRemoteOps>,
    pub(crate) staging_base_dir: PathBuf,
    pub(crate) poll_interval: Duration,
    pub(crate) manifest: Option<Manifest>,
    pub(crate) secrets: Option<Arc<dyn SecretStore>>,
    pub(crate) hf_endpoint: Option<String>,
}

impl ColabTrainingRunner {
    #[must_use]
    pub fn new(
        training: TrainingService,
        jobs: JobScheduler,
        colab: Arc<dyn ColabRemoteOps>,
        staging_base_dir: impl Into<PathBuf>,
    ) -> Self {
        Self {
            training,
            jobs,
            colab,
            staging_base_dir: staging_base_dir.into(),
            poll_interval: Duration::from_secs(3),
            manifest: None,
            secrets: None,
            hf_endpoint: None,
        }
    }

    #[must_use]
    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
        self
    }

    #[must_use]
    pub fn with_manifest(mut self, manifest: Manifest) -> Self {
        self.manifest = Some(manifest);
        self
    }

    #[must_use]
    pub fn with_secrets(mut self, secrets: Arc<dyn SecretStore>) -> Self {
        self.secrets = Some(secrets);
        self
    }

    #[must_use]
    pub fn with_hf_endpoint(mut self, hf_endpoint: Option<String>) -> Self {
        self.hf_endpoint = hf_endpoint;
        self
    }

    /// Enqueue a Colab training job. `Principal::Agent` callers enter `AwaitingApproval` until Owner approval.
    pub fn enqueue_train_job(
        &self,
        principal: &Principal,
        req: &ColabTrainRequest,
    ) -> Result<JobSnapshot, TrainingError> {
        let clean_proj = validate_safe_slug(req.project_name.trim())?;
        let _scope = self.training.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Run,
        )?;
        Ok(self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::ColabTrain,
            label: format!("Colab LoRA training: {clean_proj}"),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: Some(ResourceRef {
                kind: ResourceKind::LoraProject,
                id: clean_proj.to_owned(),
            }),
            payload: JobPayload::ColabTrain(req.clone()),
            requires_approval: !principal.is_owner(),
        })?)
    }

    pub(crate) async fn ensure_session(
        &self,
        req: &ColabTrainRequest,
        cancel: &CancellationToken,
        opts: &ColabCallOptions,
    ) -> Result<String, TrainingError> {
        if let Some(preferred) = req.session.as_deref().filter(|s| !s.trim().is_empty()) {
            return Ok(preferred.trim().to_owned());
        }
        let listed = self.colab.list_sessions(cancel.clone()).await?;
        if let Some(first) = listed.sessions.first() {
            return Ok(first.name.clone());
        }
        let created = self
            .colab
            .create_session(
                ColabSessionCreateParams {
                    session: format!("lora-{}", req.project_name),
                    gpu: Some(req.gpu.clone()),
                    retries: Some(2),
                },
                opts.clone(),
            )
            .await?;
        Ok(created.session.name)
    }

    fn report_stage(
        &self,
        job_id: &JobId,
        stage: &str,
        session: Option<&str>,
        prepared_count: Option<usize>,
    ) {
        let _ = self.jobs.update_progress(
            job_id,
            &JobProgressSnapshot::TrainingStage {
                stage: stage.to_owned(),
                session: session.map(ToOwned::to_owned),
                prepared_count,
            },
        );
    }

    pub(crate) async fn ensure_drive_mounted(
        &self,
        ctx: &StageCtx<'_>,
    ) -> Result<(), TrainingError> {
        self.report_stage(ctx.job_id, "mount_drive", Some(ctx.session), None);
        let drive = self
            .colab
            .check_drive(
                ColabDriveParams {
                    session: ctx.session.to_owned(),
                    drive_root: ctx.drive_root.to_owned(),
                },
                ctx.cancel.clone(),
            )
            .await?;
        if !drive.mounted {
            let _ = self
                .colab
                .mount_drive(
                    ColabDriveParams {
                        session: ctx.session.to_owned(),
                        drive_root: ctx.drive_root.to_owned(),
                    },
                    ctx.opts.clone(),
                )
                .await?;
        }
        Ok(())
    }

    pub(crate) async fn probe_runtime(
        &self,
        ctx: &StageCtx<'_>,
    ) -> Result<RuntimeProbeInfo, TrainingError> {
        self.report_stage(ctx.job_id, "runtime_probe", Some(ctx.session), None);
        let row = self.training.load_project_row(ctx.project)?;
        let probe_res = exec_simple(
            &self.colab,
            ctx.session,
            build_probe_script(ctx.project, &row.base_model, ctx.drive_root, ctx.lora_root),
            30.0,
            2,
            false,
            ctx.opts.clone(),
        )
        .await?;
        let probe = parse_marker_json(
            &probe_res.output,
            "LORA_PROBE_BEGIN",
            "LORA_PROBE_END",
            "probe",
        )?;
        Ok(RuntimeProbeInfo {
            venv_ready: probe
                .get("venvReady")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            sd_scripts_ready: probe
                .get("sdScriptsReady")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            vram_total_mib: probe
                .get("vramTotalMiB")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|&v| v > 0),
            base_model_path: probe
                .get("baseModelPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
        })
    }

    async fn stage_dataset_bundle(
        &self,
        ctx: &StageCtx<'_>,
        gpu_vram_mib: Option<u32>,
        base_model_path: Option<String>,
        remote_proj_dir: &str,
        staging_dir: &std::path::Path,
        tar_path: &std::path::Path,
    ) -> Result<(usize, BuiltTrainPlan), TrainingError> {
        let training = self.training.clone();
        let project = ctx.project.to_owned();
        let allow_untagged = ctx.req.allow_untagged;
        let preset_override = ctx.req.preset;
        let target_steps_override = ctx.req.target_steps;
        let remote_ds_cfg = format!("{remote_proj_dir}/04_output/dataset.toml");
        let cfg_dir = staging_dir.join("04_output");
        let staging_dir_bg = staging_dir.to_path_buf();
        let tar_path_bg = tar_path.to_path_buf();
        tokio::task::spawn_blocking(move || -> Result<(usize, BuiltTrainPlan), TrainingError> {
            let prep = training.prepare_project(
                &Principal::Owner,
                &project,
                &staging_dir_bg,
                allow_untagged,
            )?;
            let (_plan_cfg, built) = training.build_training_plan_for_remote(
                &Principal::Owner,
                &project,
                preset_override,
                target_steps_override,
                gpu_vram_mib,
                base_model_path,
                Some(remote_ds_cfg),
                &cfg_dir,
            )?;
            let proj_toml = staging_dir_bg.join("project.toml");
            let _ = build_dataset_tar_gz(
                &prep.dataset_dir,
                &[
                    ("project.toml", proj_toml.as_path()),
                    (
                        "04_output/train_config.toml",
                        built.train_config_path.as_path(),
                    ),
                    (
                        "04_output/dataset.toml",
                        built.dataset_config_path.as_path(),
                    ),
                ],
                &tar_path_bg,
            )?;
            Ok((prep.prepared_count, built))
        })
        .await
        .map_err(|err| TrainingError::Internal(format!("prepare task failed: {err}")))?
    }

    pub(crate) async fn prepare_and_upload_dataset(
        &self,
        ctx: &StageCtx<'_>,
        gpu_vram_mib: Option<u32>,
        base_model_path: Option<String>,
    ) -> Result<(usize, BuiltTrainPlan), TrainingError> {
        self.report_stage(ctx.job_id, "prepare", Some(ctx.session), None);
        let staging_dir = self.staging_base_dir.join(ctx.project);
        let tar_path = staging_dir.join("dataset_bundle.tar.gz");
        let remote_proj_dir = format!("{}/projects/{}", ctx.lora_root, ctx.project);
        let (prepared_count, built_plan) = self
            .stage_dataset_bundle(
                ctx,
                gpu_vram_mib,
                base_model_path,
                &remote_proj_dir,
                &staging_dir,
                &tar_path,
            )
            .await?;

        self.report_stage(
            ctx.job_id,
            "upload_chunked",
            Some(ctx.session),
            Some(prepared_count),
        );
        let remote_tar = format!("/content/lora_work/{}/dataset_bundle.tar.gz", ctx.project);
        let upload_res = self
            .colab
            .upload_chunked(
                ColabUploadChunkedParams {
                    session: ctx.session.to_owned(),
                    local_path: tar_path.to_string_lossy().into_owned(),
                    remote_tmp_path: remote_tar.clone(),
                    part_prefix: format!("lora_{}_part_", ctx.project),
                    part_bytes: Some(4 * 1024 * 1024),
                    existing_parts: None,
                    ssh_key_path: None,
                },
                ctx.opts.clone(),
            )
            .await?;
        let extract_res = exec_simple(
            &self.colab,
            ctx.session,
            build_extract_dataset_script(&remote_tar, &upload_res.part_paths, &remote_proj_dir),
            60.0,
            2,
            false,
            ctx.opts.clone(),
        )
        .await?;
        if extract_res.exit_code != 0 {
            return Err(TrainingError::Internal(format!(
                "Dataset extraction failed (exit {}): {}",
                extract_res.exit_code, extract_res.output
            )));
        }
        Ok((prepared_count, built_plan))
    }

    fn resolve_model_download_spec(&self, base_model: &str) -> (Option<String>, Option<String>) {
        let Some(manifest) = &self.manifest else {
            return (None, None);
        };
        let Some(spec) = manifest.models.iter().find(|m| m.save_as == base_model) else {
            return (None, None);
        };
        let url = resolve_model_url(spec, self.hf_endpoint.as_deref());
        if url.is_empty() {
            return (None, None);
        }
        let sha = (!spec.sha256.trim().is_empty()).then(|| spec.sha256.clone());
        (Some(url), sha)
    }

    async fn setup_and_launch(
        &self,
        ctx: &StageCtx<'_>,
        probe: &RuntimeProbeInfo,
        built: &BuiltTrainPlan,
    ) -> Result<(), TrainingError> {
        if !(probe.venv_ready && probe.sd_scripts_ready) {
            self.report_stage(ctx.job_id, "setup_train_env", Some(ctx.session), None);
            run_setup_train_env(&self.colab, ctx.session, ctx.opts.clone()).await?;
        }

        self.report_stage(ctx.job_id, "start_bg_kernel", Some(ctx.session), None);
        let row = self.training.load_project_row(ctx.project)?;
        let (model_url, model_sha256) = self.resolve_model_download_spec(&row.base_model);
        let kernel_code = build_kernel_train_code(&KernelTrainLaunchSpec {
            project: ctx.project,
            drive_root: ctx.drive_root,
            lora_root: ctx.lora_root,
            base_model: &row.base_model,
            steps_per_epoch: built.steps_per_epoch,
            max_train_epochs: built.max_train_epochs,
            total_steps: built.total_steps,
            model_url: model_url.as_deref(),
            model_sha256: model_sha256.as_deref(),
            resume: ctx.req.resume,
        });
        let _ = self
            .colab
            .start_bg_kernel(
                ColabKernelStartBgParams {
                    session: ctx.session.to_owned(),
                    code: kernel_code,
                    ready_marker: "LORA_DETACHED_PID".to_owned(),
                    ready_timeout_s: Some(45.0),
                    env: workbench_compute::colab_ops::resolve_hf_env(self.secrets.as_ref()),
                },
                ctx.cancel.clone(),
            )
            .await?;
        Ok(())
    }

    async fn deploy_checkpoint(&self, ctx: &StageCtx<'_>) -> Result<Option<String>, TrainingError> {
        if !ctx.req.auto_deploy {
            return Ok(None);
        }
        self.report_stage(ctx.job_id, "deploy_lora", Some(ctx.session), None);
        let dep_res = exec_simple(
            &self.colab,
            ctx.session,
            build_deploy_lora_script(
                ctx.project,
                ctx.drive_root,
                ctx.lora_root,
                ctx.req
                    .checkpoint_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            ),
            60.0,
            2,
            false,
            ctx.opts.clone(),
        )
        .await?;
        Ok(parse_marker_json(
            &dep_res.output,
            "LORA_DEPLOY_BEGIN",
            "LORA_DEPLOY_END",
            "deploy",
        )
        .ok()
        .and_then(|v| {
            v.get("deployed")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        }))
    }

    /// Execute a previously queued (or approved) Colab training job through all stages.
    pub async fn execute_train_job(
        &self,
        job_id: &JobId,
        req: &ColabTrainRequest,
    ) -> Result<ColabTrainOutcome, TrainingError> {
        self.jobs
            .run_job(
                job_id,
                |cancel| async move { self.run_stages(job_id, req, &cancel).await },
                |res| Some(JobResultPayload::ColabTrain(res.clone())),
                TrainingError::is_cancelled,
                Some("Training cancelled by user."),
            )
            .await
    }

    async fn run_stages(
        &self,
        job_id: &JobId,
        req: &ColabTrainRequest,
        cancel: &CancellationToken,
    ) -> Result<ColabTrainOutcome, TrainingError> {
        let clean_proj = validate_safe_slug(req.project_name.trim())?;
        let (drive_root, lora_root) =
            resolve_roots(req.drive_root.as_deref(), req.lora_root.as_deref());
        let opts = ColabCallOptions {
            cancel: cancel.clone(),
            on_prompt: Some(job_prompt_callback(self.jobs.clone(), job_id.clone())),
            on_log: Some(job_log_callback(self.jobs.clone(), job_id.clone())),
        };

        self.report_stage(job_id, "ensure_session", None, None);
        let session = self.ensure_session(req, cancel, &opts).await?;
        let ctx = StageCtx {
            job_id,
            session: &session,
            project: clean_proj,
            drive_root: &drive_root,
            lora_root: &lora_root,
            req,
            cancel,
            opts: &opts,
        };

        self.ensure_drive_mounted(&ctx).await?;
        let probe = self.probe_runtime(&ctx).await?;
        let (prepared_count, built_plan) = self
            .prepare_and_upload_dataset(&ctx, probe.vram_total_mib, probe.base_model_path.clone())
            .await?;
        self.setup_and_launch(&ctx, &probe, &built_plan).await?;
        poll_detached_training(
            &self.jobs,
            &self.colab,
            job_id,
            &session,
            clean_proj,
            self.poll_interval,
            cancel,
        )
        .await?;
        let deployed_checkpoint = self.deploy_checkpoint(&ctx).await?;

        Ok(ColabTrainOutcome {
            session,
            prepared_count,
            deployed_checkpoint,
        })
    }
}
