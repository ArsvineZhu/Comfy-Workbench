use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabCallOptions, ColabRemoteOps, PromptCallback};
use workbench_contracts::{
    AccessLevel, ColabDriveParams, ColabExecParams, ColabKernelStartBgParams,
    ColabSessionCreateParams, ColabUploadChunkedParams, JobId, JobInputPrompt, JobKind,
    JobSnapshot, LoraPreset, Principal, PromptReplyParams, ResourceKind, ResourceRef,
};
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};

use crate::error::TrainingError;
use crate::prepare::build_dataset_tar_gz;
use crate::project::TrainingService;
use crate::remote_scripts::{
    DEFAULT_DRIVE_ROOT, DEFAULT_LORA_CLOUD_ROOT, build_deploy_lora_script,
    build_extract_dataset_script, build_kernel_train_code, build_probe_script,
    build_setup_train_env_script, parse_marker_json,
};
use crate::runner_poll::poll_detached_training;
use crate::store_ops::preset_to_str;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabTrainRequest {
    pub project_name: String,
    pub session: Option<String>,
    pub gpu: String,
    pub preset: Option<LoraPreset>,
    pub resume: bool,
    pub target_steps: Option<u32>,
    pub auto_deploy: bool,
    pub drive_root: Option<String>,
    pub lora_root: Option<String>,
    pub allow_untagged: bool,
    #[serde(default)]
    pub checkpoint_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabTrainOutcome {
    pub session: String,
    pub prepared_count: usize,
    pub deployed_checkpoint: Option<String>,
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
        }
    }

    #[must_use]
    pub fn with_poll_interval(mut self, interval: Duration) -> Self {
        self.poll_interval = interval;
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
            payload: serde_json::to_value(req)?,
            requires_approval: !principal.is_owner(),
        })?)
    }

    pub(crate) fn build_prompt_bridge(&self, job_id: JobId) -> PromptCallback {
        let jobs = self.jobs.clone();
        Arc::new(move |req| {
            let jobs = jobs.clone();
            let job_id = job_id.clone();
            Box::pin(async move {
                let prompt = JobInputPrompt {
                    prompt_id: req.prompt_id.clone(),
                    kind: req.kind,
                    prompt: req.prompt,
                    url: req.url,
                };
                match jobs.request_input(&job_id, prompt) {
                    Ok(rx) => {
                        let mut reply = rx.await.unwrap_or(PromptReplyParams {
                            prompt_id: req.prompt_id.clone(),
                            reply: String::new(),
                            cancelled: true,
                        });
                        if reply.prompt_id.trim().is_empty() {
                            reply.prompt_id = req.prompt_id;
                        }
                        reply
                    }
                    Err(_) => PromptReplyParams {
                        prompt_id: req.prompt_id,
                        reply: String::new(),
                        cancelled: true,
                    },
                }
            })
        })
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

    pub(crate) async fn ensure_drive_mounted(
        &self,
        ctx: &StageCtx<'_>,
    ) -> Result<(), TrainingError> {
        let _ = self
            .jobs
            .update_progress(ctx.job_id, &json!({"stage": "mount_drive"}));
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

    pub(crate) async fn prepare_and_upload_dataset(
        &self,
        ctx: &StageCtx<'_>,
    ) -> Result<usize, TrainingError> {
        let _ = self
            .jobs
            .update_progress(ctx.job_id, &json!({"stage": "prepare"}));
        let staging_dir = self.staging_base_dir.join(ctx.project);
        let prep = self.training.prepare_project(
            &Principal::Owner,
            ctx.project,
            &staging_dir,
            ctx.req.allow_untagged,
        )?;
        let tar_path = staging_dir.join("dataset_bundle.tar.gz");
        let proj_toml = staging_dir.join("project.toml");
        let _ = build_dataset_tar_gz(
            &prep.dataset_dir,
            &[("project.toml", proj_toml.as_path())],
            &tar_path,
        )?;

        let _ = self
            .jobs
            .update_progress(ctx.job_id, &json!({"stage": "upload_chunked"}));
        let remote_tar = format!("/content/lora_work/{}/dataset_bundle.tar.gz", ctx.project);
        let _ = self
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
        let remote_proj_dir = format!("{}/projects/{}", ctx.lora_root, ctx.project);
        let _ = self
            .colab
            .exec_script(
                ColabExecParams {
                    session: ctx.session.to_owned(),
                    script: build_extract_dataset_script(&remote_tar, &remote_proj_dir),
                    timeout_s: Some(60.0),
                    env: None,
                    max_retries: Some(2),
                    stream: Some(false),
                },
                ctx.opts.clone(),
            )
            .await?;
        Ok(prep.prepared_count)
    }

    async fn probe_setup_and_launch(&self, ctx: &StageCtx<'_>) -> Result<(), TrainingError> {
        let _ = self
            .jobs
            .update_progress(ctx.job_id, &json!({"stage": "runtime_probe"}));
        let (row, _) = self.training.load_prepare_inputs(ctx.project)?;
        let probe_res = self
            .colab
            .exec_script(
                ColabExecParams {
                    session: ctx.session.to_owned(),
                    script: build_probe_script(
                        ctx.project,
                        &row.base_model,
                        ctx.drive_root,
                        ctx.lora_root,
                    ),
                    timeout_s: Some(30.0),
                    env: None,
                    max_retries: Some(2),
                    stream: Some(false),
                },
                ctx.opts.clone(),
            )
            .await?;
        let probe = parse_marker_json(
            &probe_res.output,
            "LORA_PROBE_BEGIN",
            "LORA_PROBE_END",
            "probe",
        )?;
        let venv_ready = probe
            .get("venvReady")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let sd_ready = probe
            .get("sdScriptsReady")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !(venv_ready && sd_ready) {
            let _ = self
                .jobs
                .update_progress(ctx.job_id, &json!({"stage": "setup_train_env"}));
            let _ = self
                .colab
                .exec_script(
                    ColabExecParams {
                        session: ctx.session.to_owned(),
                        script: build_setup_train_env_script(ctx.drive_root, ctx.lora_root),
                        timeout_s: Some(600.0),
                        env: None,
                        max_retries: Some(1),
                        stream: Some(true),
                    },
                    ctx.opts.clone(),
                )
                .await?;
        }

        let _ = self
            .jobs
            .update_progress(ctx.job_id, &json!({"stage": "start_bg_kernel"}));
        let eff_preset = preset_to_str(ctx.req.preset.unwrap_or(row.preset));
        let kernel_code = build_kernel_train_code(
            ctx.project,
            eff_preset,
            ctx.drive_root,
            ctx.lora_root,
            ctx.req.resume,
            ctx.req.target_steps,
        );
        let _ = self
            .colab
            .start_bg_kernel(
                ColabKernelStartBgParams {
                    session: ctx.session.to_owned(),
                    code: kernel_code,
                    ready_marker: "LORA_DETACHED_PID".to_owned(),
                    ready_timeout_s: Some(45.0),
                    env: None,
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
        let _ = self
            .jobs
            .update_progress(ctx.job_id, &json!({"stage": "deploy_lora"}));
        let dep_res = self
            .colab
            .exec_script(
                ColabExecParams {
                    session: ctx.session.to_owned(),
                    script: build_deploy_lora_script(
                        ctx.project,
                        ctx.drive_root,
                        ctx.lora_root,
                        ctx.req
                            .checkpoint_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty()),
                    ),
                    timeout_s: Some(60.0),
                    env: None,
                    max_retries: Some(2),
                    stream: Some(false),
                },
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
        let (_snap, cancel) = self.jobs.mark_running(job_id)?;
        let outcome = self.run_stages(job_id, req, &cancel).await;
        match outcome {
            Ok(res) => {
                let val = serde_json::to_value(&res)?;
                let _ = self.jobs.complete(job_id, Some(&val));
                Ok(res)
            }
            Err(err) if err.is_cancelled() => {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Training cancelled by user.");
                let _ = self.jobs.mark_cancelled(job_id, None);
                Err(TrainingError::Cancelled)
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(err)
            }
        }
    }

    async fn run_stages(
        &self,
        job_id: &JobId,
        req: &ColabTrainRequest,
        cancel: &CancellationToken,
    ) -> Result<ColabTrainOutcome, TrainingError> {
        let clean_proj = validate_safe_slug(req.project_name.trim())?;
        let drive_root = req.drive_root.as_deref().unwrap_or(DEFAULT_DRIVE_ROOT);
        let lora_root = req.lora_root.as_deref().unwrap_or(DEFAULT_LORA_CLOUD_ROOT);
        let opts = ColabCallOptions {
            cancel: cancel.clone(),
            on_prompt: Some(self.build_prompt_bridge(job_id.clone())),
            on_log: None,
        };

        let _ = self
            .jobs
            .update_progress(job_id, &json!({"stage": "ensure_session"}));
        let session = self.ensure_session(req, cancel, &opts).await?;
        let ctx = StageCtx {
            job_id,
            session: &session,
            project: clean_proj,
            drive_root,
            lora_root,
            req,
            cancel,
            opts: &opts,
        };

        self.ensure_drive_mounted(&ctx).await?;
        let prepared_count = self.prepare_and_upload_dataset(&ctx).await?;
        self.probe_setup_and_launch(&ctx).await?;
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
