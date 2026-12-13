use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_compute::{ColabCallOptions, ColabRemoteOps, job_prompt_callback};
pub use workbench_contracts::ColabStageKind;
use workbench_contracts::{
    AccessLevel, ColabExecParams, ColabReadinessReport, ColabStageOutcome,
    ComputePreflightResponse, JobId, JobKind, JobPayload, JobProgressSnapshot, JobResultPayload,
    JobSnapshot, Principal, ResourceKind, ResourceRef,
};
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};

use crate::error::TrainingError;
use crate::progress::parse_train_progress;
use crate::remote_scripts::{
    build_deploy_lora_script, build_poll_script, build_probe_script, build_stop_train_script,
    parse_marker_json,
};
use crate::runner::{
    ColabTrainRequest, ColabTrainingRunner, StageCtx, exec_simple, job_log_callback, resolve_roots,
    run_setup_train_env,
};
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
        String::new(),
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
        let (row, raw_item_count, active_item_count) =
            self.training.load_project_row_with_counts(clean_proj)?;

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

        let (drv, lr) = resolve_roots(drive_root, lora_root);
        let probe = self
            .colab
            .exec_script(
                ColabExecParams {
                    session: session.clone(),
                    script: build_probe_script(clean_proj, &row.base_model, &drv, &lr),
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
        self.jobs
            .run_job(
                job_id,
                |cancel| async move { self.run_stage_inner(job_id, stage, req, &cancel).await },
                |outcome| Some(JobResultPayload::ColabStage(outcome.clone())),
                TrainingError::is_cancelled,
                Some("Training stage cancelled by user."),
            )
            .await
    }

    async fn run_stage_inner(
        &self,
        job_id: &JobId,
        stage: ColabStageKind,
        req: &ColabTrainRequest,
        cancel: &CancellationToken,
    ) -> Result<ColabStageOutcome, TrainingError> {
        let clean_proj = validate_safe_slug(req.project_name.trim())?;
        let (drive_root, lora_root) =
            resolve_roots(req.drive_root.as_deref(), req.lora_root.as_deref());
        let opts = ColabCallOptions {
            cancel: cancel.clone(),
            on_prompt: Some(job_prompt_callback(self.jobs.clone(), job_id.clone())),
            on_log: Some(job_log_callback(self.jobs.clone(), job_id.clone())),
        };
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

        match stage {
            ColabStageKind::Push => {
                self.ensure_drive_mounted(&ctx).await?;
                let probe = self.probe_runtime(&ctx).await.unwrap_or_default();
                let (prepared_count, _) = self
                    .prepare_and_upload_dataset(
                        &ctx,
                        probe.vram_total_mib,
                        probe.base_model_path.clone(),
                    )
                    .await?;
                let mut out = stage_outcome(stage, session);
                out.prepared_count = Some(prepared_count);
                Ok(out)
            }
            ColabStageKind::Setup => {
                self.ensure_drive_mounted(&ctx).await?;
                run_setup_train_env(&self.colab, &session, opts).await?;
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
        let res = exec_simple(
            &self.colab,
            ctx.session,
            build_deploy_lora_script(ctx.project, ctx.drive_root, ctx.lora_root, ckpt),
            120.0,
            1,
            false,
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

const MAX_PROGRESS_HEAD_LINES: usize = 100;
const MAX_PROGRESS_TAIL_LINES: usize = 2_000;

fn fold_carriage_return(raw: &str) -> String {
    raw.split('\r')
        .rfind(|seg| !seg.trim().is_empty())
        .map_or_else(String::new, |seg| seg.trim_end().to_owned())
}

fn has_epoch_number(line: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = line[start..].find("epoch:") {
        let after = line[start + pos + "epoch:".len()..].trim_start();
        if after.as_bytes().first().is_some_and(u8::is_ascii_digit) {
            return true;
        }
        start += pos + "epoch:".len();
    }
    false
}

fn is_epoch_continuation(trimmed: &str) -> bool {
    let starts_with_digits = trimmed.as_bytes().first().is_some_and(u8::is_ascii_digit);
    (starts_with_digits || trimmed.starts_with("epoch:")) && has_epoch_number(trimmed)
}

fn is_tqdm_step_line(line: &str) -> bool {
    line.contains("steps:") && line.contains('|') && line.contains('[')
}

fn dedup_key(line: &str) -> &str {
    if let Some(idx) = line.find("epoch is incremented.") {
        &line[idx..]
    } else {
        line
    }
}

/// Normalizes raw polled stdout/stderr chunks across poll boundaries:
/// buffers partial lines, folds terminal `\r` overwrites, rejoins Rich-wrapped
/// `epoch is incremented` lines, deduplicates worker noise, and coalesces tqdm bursts.
#[derive(Debug, Default)]
pub struct PollLogNormalizer {
    pending_partial: String,
    pending_epoch_prefix: Option<String>,
    last_dedup_key: Option<String>,
}

impl PollLogNormalizer {
    pub fn push_chunk(&mut self, chunk: &str, flush_tail: bool) -> Vec<String> {
        if !chunk.is_empty() {
            self.pending_partial.push_str(chunk);
        }

        let mut raw_lines = Vec::new();
        while let Some(nl_idx) = self.pending_partial.find('\n') {
            let line = self.pending_partial[..nl_idx].to_owned();
            self.pending_partial.drain(..=nl_idx);
            raw_lines.push(line);
        }

        if flush_tail {
            if !self.pending_partial.is_empty() {
                raw_lines.push(std::mem::take(&mut self.pending_partial));
            }
        } else {
            let trimmed_tail = self.pending_partial.trim_end();
            if trimmed_tail.ends_with(']') && is_tqdm_step_line(trimmed_tail) {
                raw_lines.push(std::mem::take(&mut self.pending_partial));
            } else if let Some(last_cr) = self.pending_partial.rfind('\r') {
                let prefix = self.pending_partial[..last_cr].to_owned();
                self.pending_partial.drain(..=last_cr);
                if !prefix.trim().is_empty() {
                    raw_lines.push(prefix);
                }
            }
        }

        let mut rejoined = Vec::new();
        for raw in raw_lines {
            let folded = fold_carriage_return(&raw);
            if folded.trim().is_empty() {
                continue;
            }
            if let Some(prefix) = self.pending_epoch_prefix.take() {
                let trimmed = folded.trim();
                if is_epoch_continuation(trimmed) {
                    rejoined.push(format!("{prefix} ({trimmed})"));
                    continue;
                }
                rejoined.push(prefix);
            }
            if folded.contains("epoch is incremented.") && !has_epoch_number(&folded) {
                self.pending_epoch_prefix = Some(folded);
                continue;
            }
            rejoined.push(folded);
        }

        if flush_tail && let Some(prefix) = self.pending_epoch_prefix.take() {
            rejoined.push(prefix);
        }

        let mut batch_out: Vec<String> = Vec::new();
        for line in rejoined {
            let key = dedup_key(&line);
            if self.last_dedup_key.as_deref() == Some(key) {
                continue;
            }
            self.last_dedup_key = Some(key.to_owned());
            if is_tqdm_step_line(&line)
                && batch_out.last().is_some_and(|prev| is_tqdm_step_line(prev))
                && let Some(slot) = batch_out.last_mut()
            {
                *slot = line;
                continue;
            }
            batch_out.push(line);
        }
        batch_out
    }
}

pub fn format_remote_exit_error(code: i64, collected_lines: &[String]) -> String {
    if code == 2
        && let Some(summary) = collected_lines
            .iter()
            .rev()
            .find_map(|line| line.split("[run_train] ").nth(1))
            .map(|rest| rest.trim().trim_end_matches('.'))
            .filter(|rest| rest.starts_with("Already completed"))
    {
        return format!(
            "续训已达目标步数（{summary}）：可调高目标总步数后续训、关闭「从断点续训」重训，或直接部署现有权重"
        );
    }
    format!("Remote training exited with code {code}")
}

fn push_bounded_lines(collected: &mut Vec<String>, new_lines: &[String]) {
    collected.extend(new_lines.iter().cloned());
    let max_total = MAX_PROGRESS_HEAD_LINES + MAX_PROGRESS_TAIL_LINES;
    if collected.len() > max_total {
        let drop_end = collected.len() - MAX_PROGRESS_TAIL_LINES;
        collected.drain(MAX_PROGRESS_HEAD_LINES..drop_end);
    }
}

fn ingest_poll_output(
    jobs: &JobScheduler,
    job_id: &JobId,
    state: &Value,
    exit_code: Option<i64>,
    normalizer: &mut PollLogNormalizer,
    collected_lines: &mut Vec<String>,
) {
    let head = state.get("head").and_then(Value::as_str).unwrap_or("");
    if !head.is_empty() && collected_lines.is_empty() {
        let head_lines = PollLogNormalizer::default().push_chunk(head, true);
        if !head_lines.is_empty() {
            push_bounded_lines(collected_lines, &head_lines);
        }
    }
    let chunk = state.get("chunk").and_then(Value::as_str).unwrap_or("");
    if !chunk.is_empty() || exit_code.is_some() {
        let batch_lines = normalizer.push_chunk(chunk, exit_code.is_some());
        if !batch_lines.is_empty() {
            for line in &batch_lines {
                let _ = jobs.append_log(job_id, "info", line);
            }
            push_bounded_lines(collected_lines, &batch_lines);
            if let Some(parsed) = parse_train_progress(collected_lines, None) {
                let snap = parsed.to_snapshot("training");
                let _ = jobs.update_progress(job_id, &JobProgressSnapshot::TrainingMetrics(snap));
            }
        }
    }
}

pub(crate) async fn poll_detached_training(
    jobs: &JobScheduler,
    colab: &Arc<dyn ColabRemoteOps>,
    job_id: &JobId,
    session: &str,
    project: &str,
    poll_interval: Duration,
    cancel: &CancellationToken,
) -> Result<(), TrainingError> {
    let mut offset: u64 = 0;
    let mut collected_lines: Vec<String> = Vec::new();
    let mut normalizer = PollLogNormalizer::default();
    let mut stop_sent = false;
    let mut idle_missing = 0_u32;

    loop {
        if cancel.is_cancelled() && !stop_sent {
            let _ = jobs.append_log(
                job_id,
                "warn",
                "Cancellation requested: sending SIGTERM to remote trainer",
            );
            let _ = exec_simple(
                colab,
                session,
                build_stop_train_script(project),
                20.0,
                1,
                false,
                ColabCallOptions::default(),
            )
            .await;
            stop_sent = true;
        }

        let poll_res = exec_simple(
            colab,
            session,
            build_poll_script(project, offset, 16_384),
            30.0,
            2,
            false,
            ColabCallOptions::default(),
        )
        .await?;
        let state =
            parse_marker_json(&poll_res.output, "LORA_POLL_BEGIN", "LORA_POLL_END", "poll")?;

        if let Some(next_off) = state.get("nextOffset").and_then(Value::as_u64) {
            offset = next_off;
        }
        let exit_code = state.get("exitCode").and_then(Value::as_i64);
        ingest_poll_output(
            jobs,
            job_id,
            &state,
            exit_code,
            &mut normalizer,
            &mut collected_lines,
        );

        if let Some(code) = exit_code {
            if stop_sent {
                return Err(TrainingError::Cancelled);
            }
            if code != 0 {
                return Err(TrainingError::Internal(format_remote_exit_error(
                    code,
                    &collected_lines,
                )));
            }
            return Ok(());
        }

        let running = state
            .get("running")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if running {
            idle_missing = 0;
        } else {
            idle_missing += 1;
            if idle_missing >= 4 {
                return Err(TrainingError::Internal(
                    "Remote training process disappeared without exit code".to_owned(),
                ));
            }
        }

        tokio::select! {
            () = tokio::time::sleep(poll_interval) => {}
            () = cancel.cancelled(), if !stop_sent => {}
        }
    }
}
