use std::collections::BTreeSet;
use std::sync::Arc;

use workbench_compute::LogCallback;
use workbench_contracts::{
    JobId, JobProgressSnapshot, JobResultPayload, Principal, TagProjectResponse,
    VisionAnalyzeRequest, VisionComputeMode,
};

use workbench_vision::{MODEL_PIXAI_CONFIG, MODEL_PIXAI_ONNX, MODEL_WATERMARK_DETECTOR};

use crate::AppServices;

fn backend_label(mode: VisionComputeMode) -> &'static str {
    match mode {
        VisionComputeMode::Auto => "auto",
        VisionComputeMode::Cloud => "cloud",
        VisionComputeMode::Local => "local",
    }
}

impl AppServices {
    pub fn spawn_lora_tag(
        self: &Arc<Self>,
        job_id: JobId,
        project_name: String,
        force: bool,
        compute_mode: VisionComputeMode,
        raw_threshold: Option<f64>,
    ) {
        let services = Arc::clone(self);
        self.dispatcher.spawn(async move {
            execute_lora_tag(
                &services,
                &job_id,
                &project_name,
                force,
                compute_mode,
                raw_threshold,
            )
            .await;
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
            services.run_watermark_scan(job_id, shas, threshold).await;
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
        let total = shas.len();
        let mut scanned = 0_usize;
        let mut failed = 0_usize;
        let _ = self.jobs.update_progress(
            &job_id,
            &JobProgressSnapshot::WatermarkScan {
                scanned,
                failed,
                total,
            },
        );
        let _ = self.jobs.append_log(
            &job_id,
            "info",
            &format!("Watermark scan started: {total} asset(s)"),
        );
        if total > 0
            && let Err(err) = self
                .vision
                .ensure_model_path(MODEL_WATERMARK_DETECTOR, cancel.clone())
                .await
        {
            if err.is_cancelled() || cancel.is_cancelled() {
                let _ = self.jobs.mark_cancelled(&job_id, None);
            } else {
                let msg = format!("Watermark detector model unavailable: {err}");
                let _ = self.jobs.append_log(&job_id, "error", &msg);
                let _ = self.jobs.fail(&job_id, msg);
            }
            return;
        }
        let mut first_error: Option<String> = None;
        for sha in &shas {
            if cancel.is_cancelled() {
                let _ = self.jobs.mark_cancelled(&job_id, None);
                return;
            }
            match self
                .vision
                .detect_watermarks(&Principal::Owner, sha, threshold, cancel.clone())
                .await
            {
                Ok(_) => scanned += 1,
                Err(err) if err.is_cancelled() => {
                    let _ = self.jobs.mark_cancelled(&job_id, None);
                    return;
                }
                Err(err) => {
                    failed += 1;
                    if first_error.is_none() {
                        first_error = Some(err.to_string());
                    }
                    let short_sha = &sha[..12.min(sha.len())];
                    let _ = self.jobs.append_log(
                        &job_id,
                        "warn",
                        &format!("Watermark scan failed for {short_sha}: {err}"),
                    );
                }
            }
            let done = scanned + failed;
            let _ = self.jobs.update_progress(
                &job_id,
                &JobProgressSnapshot::WatermarkScan {
                    scanned,
                    failed,
                    total,
                },
            );
            let _ =
                self.jobs
                    .append_log(&job_id, "info", &format!("Watermark scan {done}/{total}"));
        }
        if total > 0 && scanned == 0 && failed > 0 {
            let reason = first_error.unwrap_or_else(|| "all assets failed".to_owned());
            let msg = format!("Watermark scan failed for all {failed}/{total} assets: {reason}");
            let _ = self.jobs.append_log(&job_id, "error", &msg);
            let _ = self.jobs.fail(&job_id, msg);
            return;
        }
        let _ = self.jobs.append_log(
            &job_id,
            "info",
            &format!("Watermark scan finished: scanned={scanned}, failed={failed}"),
        );
        let _ = self.jobs.complete(
            &job_id,
            Some(&JobResultPayload::WatermarkScan {
                scanned,
                failed,
                total,
            }),
        );
    }
}

struct LoraTagState<'a> {
    services: &'a Arc<AppServices>,
    job_id: &'a JobId,
    total: usize,
    cached_hits: usize,
    newly_tagged: usize,
    failed: usize,
}

impl LoraTagState<'_> {
    fn emit_progress(&self, backend: &str) {
        let _ = self.services.jobs.update_progress(
            self.job_id,
            &JobProgressSnapshot::LoraTag {
                current: self.newly_tagged + self.failed,
                total: self.total,
                newly_tagged: self.newly_tagged,
                cached_hits: self.cached_hits,
                failed: self.failed,
                backend: backend.to_owned(),
            },
        );
    }
}

async fn execute_lora_tag(
    services: &Arc<AppServices>,
    job_id: &JobId,
    project_name: &str,
    force: bool,
    compute_mode: VisionComputeMode,
    raw_threshold: Option<f64>,
) {
    let Ok((_, cancel)) = services.jobs.mark_running(job_id) else {
        return;
    };
    let (pending_shas, cached_hits) = match collect_lora_tag_pending(services, project_name, force)
    {
        Ok(pair) => pair,
        Err(msg) => {
            let _ = services.jobs.fail(job_id, msg);
            return;
        }
    };
    let mut state = LoraTagState {
        services,
        job_id,
        total: pending_shas.len(),
        cached_hits,
        newly_tagged: 0,
        failed: 0,
    };
    state.emit_progress(backend_label(compute_mode));
    let _ = services.jobs.append_log(
        job_id,
        "info",
        &format!(
            "LoRA auto-tag '{project_name}': {} pending, {cached_hits} cached (mode={compute_mode:?})",
            state.total
        ),
    );

    let cloud_tagged = if !pending_shas.is_empty() && compute_mode != VisionComputeMode::Local {
        match run_lora_tag_cloud(
            &mut state,
            &pending_shas,
            compute_mode,
            raw_threshold,
            &cancel,
        )
        .await
        {
            Ok(tagged) => tagged,
            Err(()) => return,
        }
    } else {
        BTreeSet::new()
    };

    if run_lora_tag_local(
        &mut state,
        &pending_shas,
        &cloud_tagged,
        raw_threshold,
        &cancel,
    )
    .await
    .is_err()
    {
        return;
    }

    let _ = services.jobs.append_log(
        job_id,
        "info",
        &format!(
            "LoRA auto-tag finished: newlyTagged={}, cached={}, failed={}",
            state.newly_tagged, state.cached_hits, state.failed
        ),
    );
    let _ = services.jobs.complete(
        job_id,
        Some(&JobResultPayload::LoraTag(TagProjectResponse {
            newly_tagged: state.newly_tagged,
            cached_hits: state.cached_hits,
            failed: state.failed,
        })),
    );
}

fn collect_lora_tag_pending(
    services: &AppServices,
    project_name: &str,
    force: bool,
) -> Result<(Vec<String>, usize), String> {
    let detail = services
        .training
        .get_project_detail(&Principal::Owner, project_name, false)
        .map_err(|err| err.to_string())?;
    let mut cached_hits = 0_usize;
    let mut pending_shas = Vec::new();
    for item in &detail.items {
        if item.excluded {
            continue;
        }
        let has_existing = services
            .vision
            .effective_tags(&Principal::Owner, &item.sha256)
            .is_ok_and(|eff| !eff.tags.is_empty());
        if has_existing && !force {
            cached_hits += 1;
        } else {
            pending_shas.push(item.sha256.clone());
        }
    }
    Ok((pending_shas, cached_hits))
}

async fn run_lora_tag_cloud(
    state: &mut LoraTagState<'_>,
    pending_shas: &[String],
    compute_mode: VisionComputeMode,
    raw_threshold: Option<f64>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<BTreeSet<String>, ()> {
    let jobs_log = state.services.jobs.clone();
    let log_job_id = state.job_id.clone();
    let log_cb: LogCallback = Arc::new(move |msg: String| {
        let _ = jobs_log.append_log(&log_job_id, "info", &msg);
    });
    match state
        .services
        .vision
        .tag_assets_cloud_batch(
            &Principal::Owner,
            pending_shas,
            raw_threshold,
            compute_mode,
            Some(log_cb),
            cancel.clone(),
        )
        .await
    {
        Ok((session, tagged, fallback_reason)) => {
            state.newly_tagged += tagged.len();
            if !tagged.is_empty() {
                let _ = state.services.jobs.append_log(
                    state.job_id,
                    "info",
                    &format!(
                        "Colab GPU ({}) tagged {}/{} asset(s)",
                        session.as_deref().unwrap_or("colab"),
                        tagged.len(),
                        state.total
                    ),
                );
                state.emit_progress("cloud");
            }
            if let Some(reason) = fallback_reason {
                let _ = state.services.jobs.append_log(
                    state.job_id,
                    "warn",
                    &format!("Colab unavailable ({reason}); falling back to local GPU/CPU"),
                );
            }
            Ok(tagged)
        }
        Err(err) if err.is_cancelled() || cancel.is_cancelled() => {
            let _ = state.services.jobs.mark_cancelled(state.job_id, None);
            Err(())
        }
        Err(err) => {
            let msg = err.to_string();
            let _ = state.services.jobs.append_log(state.job_id, "error", &msg);
            let _ = state.services.jobs.fail(state.job_id, msg);
            Err(())
        }
    }
}

async fn run_lora_tag_local(
    state: &mut LoraTagState<'_>,
    pending_shas: &[String],
    cloud_tagged: &BTreeSet<String>,
    raw_threshold: Option<f64>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(), ()> {
    let analyze_req = VisionAnalyzeRequest {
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
    let remaining: Vec<&String> = pending_shas
        .iter()
        .filter(|sha| !cloud_tagged.contains(*sha))
        .collect();
    if remaining.is_empty() {
        return Ok(());
    }
    for model_id in [MODEL_PIXAI_ONNX, MODEL_PIXAI_CONFIG] {
        if let Err(err) = state
            .services
            .vision
            .ensure_model_path(model_id, cancel.clone())
            .await
        {
            if err.is_cancelled() || cancel.is_cancelled() {
                let _ = state.services.jobs.mark_cancelled(state.job_id, None);
            } else {
                let msg = format!("PixAI model '{model_id}' unavailable: {err}");
                let _ = state.services.jobs.append_log(state.job_id, "error", &msg);
                let _ = state.services.jobs.fail(state.job_id, msg);
            }
            return Err(());
        }
    }
    let mut first_error: Option<String> = None;
    for sha in remaining {
        if cancel.is_cancelled() {
            let _ = state.services.jobs.mark_cancelled(state.job_id, None);
            return Err(());
        }
        match state
            .services
            .vision
            .analyze_asset(&Principal::Owner, sha, &analyze_req, cancel.clone())
            .await
        {
            Ok(_) => state.newly_tagged += 1,
            Err(err) if err.is_cancelled() || cancel.is_cancelled() => {
                let _ = state.services.jobs.mark_cancelled(state.job_id, None);
                return Err(());
            }
            Err(err) => {
                state.failed += 1;
                if first_error.is_none() {
                    first_error = Some(err.to_string());
                }
                let short_sha = &sha[..12.min(sha.len())];
                let _ = state.services.jobs.append_log(
                    state.job_id,
                    "warn",
                    &format!("Failed tagging {short_sha}: {err}"),
                );
            }
        }
        let done = state.newly_tagged + state.failed;
        state.emit_progress("local");
        let _ = state.services.jobs.append_log(
            state.job_id,
            "info",
            &format!(
                "Local tagged {done}/{} (ok={}, failed={})",
                state.total, state.newly_tagged, state.failed
            ),
        );
    }
    if state.total > 0 && state.newly_tagged == 0 && state.failed > 0 {
        let reason = first_error.unwrap_or_else(|| "all assets failed".to_owned());
        let msg = format!(
            "LoRA auto-tag failed for all {}/{} assets: {reason}",
            state.failed, state.total
        );
        let _ = state.services.jobs.append_log(state.job_id, "error", &msg);
        let _ = state.services.jobs.fail(state.job_id, msg);
        return Err(());
    }
    Ok(())
}
