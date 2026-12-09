use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_compute::ColabCallOptions;
pub use workbench_contracts::ColabStageKind;
use workbench_contracts::{
    AccessLevel, ColabExecParams, ColabReadinessReport, ColabStageOutcome,
    ComputePreflightResponse, JobId, JobKind, JobPayload, JobResultPayload, JobSnapshot, Principal,
    ResourceKind, ResourceRef,
};
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::EnqueueJobRequest;

use crate::error::TrainingError;
use crate::remote_scripts::{
    DEFAULT_DRIVE_ROOT, DEFAULT_LORA_CLOUD_ROOT, build_deploy_lora_script, build_probe_script,
    build_setup_train_env_script, parse_marker_json,
};
use crate::runner::{ColabTrainRequest, ColabTrainingRunner, StageCtx};
use crate::runner_poll::poll_detached_training;
use crate::store_ops::StoredProjectRow;

fn stage_outcome(stage: ColabStageKind, session: String) -> ColabStageOutcome {
    ColabStageOutcome {
        stage,
        session,
        prepared_count: None,
        ready: None,
        completed: None,
        deployed_checkpoint: None,
    }
}

fn readiness_stub(
    row: &StoredProjectRow,
    raw_item_count: u32,
    active_item_count: u32,
    authenticated: bool,
    session_name: Option<String>,
    sessions: Vec<String>,
    detail: String,
) -> ColabReadinessReport {
    ColabReadinessReport {
        project_name: row.name.clone(),
        preset: row.preset,
        base_model: row.base_model.clone(),
        prediction_type: row.prediction_type,
        raw_item_count,
        active_item_count,
        authenticated,
        session_available: session_name.is_some(),
        session_name,
        sessions,
        drive_mounted: false,
        venv_ready: false,
        sd_scripts_ready: false,
        base_model_ready: false,
        base_model_path: None,
        gpu_name: None,
        vram_used_mib: 0,
        vram_free_mib: 0,
        vram_total_mib: 0,
        comfy_running: false,
        comfy_queue_running: 0,
        train_running: false,
        train_pid: None,
        remote_checkpoints: Vec::new(),
        train_progress: None,
        preflight: ComputePreflightResponse::default(),
        detail,
    }
}

fn probe_bool(parsed: &Value, key: &str, default: bool) -> bool {
    parsed.get(key).and_then(Value::as_bool).unwrap_or(default)
}

fn probe_opt_u32(parsed: &Value, key: &str) -> Option<u32> {
    parsed
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
}

fn probe_u32(parsed: &Value, key: &str) -> u32 {
    probe_opt_u32(parsed, key).unwrap_or(0)
}

fn parse_probe_progress(
    parsed: &Value,
    train_running: bool,
) -> Option<workbench_contracts::TrainingProgressSnapshot> {
    if !train_running {
        return None;
    }
    let head = parsed.get("trainLogHead").and_then(Value::as_str);
    let tail = parsed.get("trainLogTail").and_then(Value::as_str);
    let target_epochs = probe_opt_u32(parsed, "trainTargetEpochs");
    let target_steps = probe_opt_u32(parsed, "trainTargetSteps");

    let lines: Vec<String> = head
        .into_iter()
        .chain(tail)
        .flat_map(str::lines)
        .map(ToOwned::to_owned)
        .collect();
    if let Some(progress) = crate::progress::parse_train_progress(&lines, target_epochs) {
        let mut snap = progress.to_snapshot("train");
        if snap.total_epochs.is_none() {
            snap.total_epochs = target_epochs;
        }
        if snap.total_steps.is_none() || snap.total_steps == Some(0) {
            snap.total_steps = target_steps;
        }
        return Some(snap);
    }
    if target_epochs.is_some() || target_steps.is_some() {
        return Some(workbench_contracts::TrainingProgressSnapshot {
            stage: "train".to_owned(),
            resumed: false,
            resume_base_step: 0,
            epoch: None,
            total_epochs: target_epochs,
            step: Some(0),
            total_steps: target_steps,
            loss: None,
            learning_rate: None,
            sec_per_it: None,
            eta_seconds: None,
            latest_checkpoint: None,
            updated_at: chrono::Utc::now(),
        });
    }
    None
}

fn readiness_from_probe(
    row: &StoredProjectRow,
    raw_item_count: u32,
    active_item_count: u32,
    authenticated: bool,
    session_name: String,
    sessions: Vec<String>,
    parsed: &Value,
) -> ColabReadinessReport {
    let train_running = probe_bool(parsed, "trainRunning", false);
    let base_model_path = parsed
        .get("baseModelPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let base_model_ready = probe_bool(parsed, "baseModelReady", base_model_path.is_some());
    let remote_checkpoints = parsed
        .get("remoteCheckpoints")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let train_pid = probe_opt_u32(parsed, "trainPid");
    let train_progress = parse_probe_progress(parsed, train_running);

    let mut report = readiness_stub(
        row,
        raw_item_count,
        active_item_count,
        authenticated,
        Some(session_name),
        sessions,
        "Colab runtime reachable".to_owned(),
    );
    report.drive_mounted = probe_bool(parsed, "driveMounted", true);
    report.venv_ready = probe_bool(parsed, "venvReady", false);
    report.sd_scripts_ready = parsed
        .get("sdScriptsReady")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    report.base_model_ready = base_model_ready;
    report.base_model_path = base_model_path;
    report.gpu_name = parsed
        .get("gpuName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    report.vram_used_mib = probe_u32(parsed, "vramUsedMiB");
    report.vram_free_mib = probe_u32(parsed, "vramFreeMiB");
    report.vram_total_mib = probe_u32(parsed, "vramTotalMiB");
    report.comfy_running = parsed
        .get("comfyRunning")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    report.comfy_queue_running = probe_u32(parsed, "comfyQueueRunning");
    report.train_running = train_running;
    report.train_pid = train_pid;
    report.remote_checkpoints = remote_checkpoints;
    report.train_progress = train_progress;
    report
}

impl ColabTrainingRunner {
    pub fn enqueue_stage_job(
        &self,
        principal: &Principal,
        project_name: &str,
        kind: JobKind,
        label: impl Into<String>,
        payload: JobPayload,
    ) -> Result<JobSnapshot, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.training.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Run,
        )?;
        Ok(self.jobs.enqueue(EnqueueJobRequest {
            kind,
            label: label.into(),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: Some(ResourceRef {
                kind: ResourceKind::LoraProject,
                id: clean_proj.to_owned(),
            }),
            payload,
            requires_approval: !principal.is_owner(),
        })?)
    }

    /// Probes existing Colab sessions (without spawning any new runtime) plus local project item readiness.
    pub async fn check_readiness(
        &self,
        principal: &Principal,
        project_name: &str,
        preferred_session: Option<&str>,
        drive_root: Option<&str>,
        lora_root: Option<&str>,
        cancel: CancellationToken,
    ) -> Result<ColabReadinessReport, TrainingError> {
        let clean_proj = validate_safe_slug(project_name.trim())?;
        let _scope = self.training.auth().check_access(
            principal,
            ResourceKind::LoraProject,
            clean_proj,
            AccessLevel::Read,
        )?;
        let (row, items) = self.training.load_prepare_inputs(clean_proj)?;
        let raw_item_count = u32::try_from(items.len()).unwrap_or(u32::MAX);
        let active_item_count =
            u32::try_from(items.iter().filter(|i| !i.audit.excluded).count()).unwrap_or(u32::MAX);

        let listed = self.colab.list_sessions(cancel.clone()).await;
        let authenticated = listed.is_ok();
        let (session_name, sessions) = match listed {
            Ok(res) => {
                let names: Vec<String> = res.sessions.iter().map(|s| s.name.clone()).collect();
                let picked = preferred_session
                    .and_then(|pref| {
                        res.sessions
                            .iter()
                            .find(|s| s.name == pref)
                            .map(|s| s.name.clone())
                    })
                    .or_else(|| res.sessions.first().map(|s| s.name.clone()));
                (picked, names)
            }
            Err(err) => {
                return Ok(readiness_stub(
                    &row,
                    raw_item_count,
                    active_item_count,
                    false,
                    None,
                    Vec::new(),
                    format!("Colab session probe unavailable: {err}"),
                ));
            }
        };

        let Some(session) = session_name else {
            return Ok(readiness_stub(
                &row,
                raw_item_count,
                active_item_count,
                authenticated,
                None,
                sessions,
                "No active Colab runtime session found".to_owned(),
            ));
        };

        let drv = drive_root.unwrap_or(DEFAULT_DRIVE_ROOT);
        let lr = lora_root.unwrap_or(DEFAULT_LORA_CLOUD_ROOT);
        let probe = self
            .colab
            .exec_script(
                ColabExecParams {
                    session: session.clone(),
                    script: build_probe_script(clean_proj, &row.base_model, drv, lr),
                    timeout_s: Some(25.0),
                    env: None,
                    max_retries: Some(1),
                    stream: Some(false),
                },
                ColabCallOptions {
                    cancel,
                    on_prompt: None,
                    on_log: None,
                },
            )
            .await;

        match probe.and_then(|res| {
            parse_marker_json(&res.output, "LORA_PROBE_BEGIN", "LORA_PROBE_END", "probe")
                .map_err(|e| workbench_compute::ComputeError::Internal(e.to_string()))
        }) {
            Ok(parsed) => Ok(readiness_from_probe(
                &row,
                raw_item_count,
                active_item_count,
                authenticated,
                session,
                sessions,
                &parsed,
            )),
            Err(err) => Ok(readiness_stub(
                &row,
                raw_item_count,
                active_item_count,
                authenticated,
                Some(session),
                sessions,
                format!("Remote probe failed: {err}"),
            )),
        }
    }

    pub async fn execute_stage_job(
        &self,
        job_id: &JobId,
        stage: ColabStageKind,
        req: &ColabTrainRequest,
    ) -> Result<ColabStageOutcome, TrainingError> {
        let (_, cancel) = self.jobs.mark_running(job_id)?;
        let res = self.run_stage_inner(job_id, stage, req, &cancel).await;
        match res {
            Ok(outcome) => {
                let _ = self
                    .jobs
                    .complete(job_id, Some(&JobResultPayload::ColabStage(outcome.clone())));
                Ok(outcome)
            }
            Err(err) if err.is_cancelled() => {
                let _ = self
                    .jobs
                    .append_log(job_id, "info", "Training stage cancelled by user.");
                let _ = self.jobs.mark_cancelled(job_id, None);
                Err(TrainingError::Cancelled)
            }
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                Err(err)
            }
        }
    }

    async fn run_stage_inner(
        &self,
        job_id: &JobId,
        stage: ColabStageKind,
        req: &ColabTrainRequest,
        cancel: &CancellationToken,
    ) -> Result<ColabStageOutcome, TrainingError> {
        let clean_proj = validate_safe_slug(req.project_name.trim())?;
        let drive_root = req.drive_root.as_deref().unwrap_or(DEFAULT_DRIVE_ROOT);
        let lora_root = req.lora_root.as_deref().unwrap_or(DEFAULT_LORA_CLOUD_ROOT);
        let opts = ColabCallOptions {
            cancel: cancel.clone(),
            on_prompt: Some(self.build_prompt_bridge(job_id.clone())),
            on_log: None,
        };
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

        match stage {
            ColabStageKind::Push => {
                self.ensure_drive_mounted(&ctx).await?;
                let prepared_count = self.prepare_and_upload_dataset(&ctx).await?;
                let mut out = stage_outcome(stage, session);
                out.prepared_count = Some(prepared_count);
                Ok(out)
            }
            ColabStageKind::Setup => {
                self.ensure_drive_mounted(&ctx).await?;
                let _ = self
                    .colab
                    .exec_script(
                        ColabExecParams {
                            session: session.clone(),
                            script: build_setup_train_env_script(drive_root, lora_root),
                            timeout_s: Some(600.0),
                            env: None,
                            max_retries: Some(1),
                            stream: Some(true),
                        },
                        opts,
                    )
                    .await?;
                let mut out = stage_outcome(stage, session);
                out.ready = Some(true);
                Ok(out)
            }
            ColabStageKind::Deploy => {
                self.ensure_drive_mounted(&ctx).await?;
                let deployed = self.run_deploy_stage(&ctx).await?;
                let mut out = stage_outcome(stage, session);
                out.completed = Some(true);
                out.deployed_checkpoint = deployed;
                Ok(out)
            }
            ColabStageKind::Attach => {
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
                let mut out = stage_outcome(stage, session);
                out.completed = Some(true);
                Ok(out)
            }
        }
    }

    async fn run_deploy_stage(&self, ctx: &StageCtx<'_>) -> Result<Option<String>, TrainingError> {
        let ckpt = ctx
            .req
            .checkpoint_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let res = self
            .colab
            .exec_script(
                ColabExecParams {
                    session: ctx.session.to_owned(),
                    script: build_deploy_lora_script(
                        ctx.project,
                        ctx.drive_root,
                        ctx.lora_root,
                        ckpt,
                    ),
                    timeout_s: Some(120.0),
                    env: None,
                    max_retries: Some(1),
                    stream: Some(false),
                },
                ctx.opts.clone(),
            )
            .await?;
        let parsed = parse_marker_json(
            &res.output,
            "LORA_DEPLOY_BEGIN",
            "LORA_DEPLOY_END",
            "deploy",
        )?;
        Ok(parsed
            .get("deployed")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned))
    }
}
