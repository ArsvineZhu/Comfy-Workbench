use std::collections::{BTreeSet, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tokio_util::sync::CancellationToken;
use workbench_compute::LogCallback;
use workbench_contracts::{
    AccessLevel, JobId, JobKind, JobPayload, JobProgressSnapshot, JobResultPayload, JobSnapshot,
    NsfwScanSummary, Principal, ResourceKind, VisionComputeMode, VisionTagParams,
};
use workbench_platform::files::validate_sha256;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::error::VisionError;
use crate::service::{MODEL_PIXAI_CONFIG, MODEL_PIXAI_ONNX, VisionService};

const PIXAI_SCAN_RAW_THRESHOLD: f64 = 0.10;

enum ScanOutcome {
    Nsfw,
    Safe,
    Failed,
    Cancelled,
}

/// Durable `JobScheduler`-backed background NSFW scan queue replacing the legacy
/// `queue.Queue(256)` daemon thread and `raw_tags.json` disk glob.
#[derive(Clone)]
pub struct NsfwScanQueue {
    vision: VisionService,
    jobs: JobScheduler,
    inflight: Arc<Mutex<HashSet<String>>>,
}

struct InflightGuard {
    inflight: Arc<Mutex<HashSet<String>>>,
    shas: Vec<String>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.inflight.lock() {
            for sha in &self.shas {
                let _ = guard.remove(sha);
            }
        }
    }
}

pub fn normalize_scan_shas(sha256s: &[String]) -> Result<Vec<String>, VisionError> {
    let mut seen = HashSet::with_capacity(sha256s.len());
    let mut clean_shas = Vec::with_capacity(sha256s.len());
    for sha in sha256s {
        let valid = validate_sha256(sha)?;
        if seen.insert(valid.to_owned()) {
            clean_shas.push(valid.to_owned());
        }
    }
    Ok(clean_shas)
}

impl NsfwScanQueue {
    pub fn new(vision: VisionService, jobs: JobScheduler) -> Self {
        Self {
            vision,
            jobs,
            inflight: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// Enqueue a deduplicated background PixAI scan for assets that lack an authoritative verdict.
    /// Returns `Ok(None)` if nothing needs scanning or no local/auto-downloadable/cloud PixAI backend is available.
    pub fn enqueue_missing_auto(
        &self,
        principal: &Principal,
        sha256s: &[String],
    ) -> Result<Option<JobSnapshot>, VisionError> {
        if sha256s.is_empty() {
            return Ok(None);
        }
        let local_ready = self.vision.models().can_ensure_model(MODEL_PIXAI_ONNX)
            && self.vision.models().can_ensure_model(MODEL_PIXAI_CONFIG);
        let cloud_ready = self.resolve_vision_compute_mode() != VisionComputeMode::Local
            && self.vision.colab().is_some();
        if !local_ready && !cloud_ready {
            return Ok(None);
        }

        let clean_shas = normalize_scan_shas(sha256s)?;
        let mut to_enqueue = Vec::new();
        {
            let mut guard = self
                .inflight
                .lock()
                .map_err(|_| VisionError::Internal("nsfw inflight lock poisoned".to_owned()))?;
            for sha in clean_shas {
                if guard.contains(&sha) {
                    continue;
                }
                if self
                    .vision
                    .resolve_authoritative_nsfw(&sha)
                    .ok()
                    .flatten()
                    .is_some()
                {
                    continue;
                }
                if !self
                    .vision
                    .assets()
                    .blob_disk_path(&sha)
                    .is_ok_and(|path| path.is_file())
                {
                    continue;
                }
                let _ = guard.insert(sha.clone());
                to_enqueue.push(sha);
            }
        }

        if to_enqueue.is_empty() {
            return Ok(None);
        }

        match self.enqueue_scan(principal, &to_enqueue) {
            Ok(snapshot) => Ok(Some(snapshot)),
            Err(err) => {
                if let Ok(mut guard) = self.inflight.lock() {
                    for sha in &to_enqueue {
                        let _ = guard.remove(sha);
                    }
                }
                Err(err)
            }
        }
    }

    /// Enqueue a batch NSFW scan job inside `JobScheduler` after verifying `&Principal` access.
    pub fn enqueue_scan(
        &self,
        principal: &Principal,
        sha256s: &[String],
    ) -> Result<JobSnapshot, VisionError> {
        let clean_shas = normalize_scan_shas(sha256s)?;
        for valid in &clean_shas {
            let _ = self.vision.auth().check_access(
                principal,
                ResourceKind::Asset,
                valid,
                AccessLevel::Read,
            )?;
        }

        let label = if clean_shas.len() == 1 {
            "NSFW scan (1 asset)".to_owned()
        } else {
            format!("NSFW scan ({} assets)", clean_shas.len())
        };
        let snapshot = self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::VisionAnalyze,
            label,
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: JobPayload::NsfwScan {
                sha256s: clean_shas,
            },
            requires_approval: false,
        })?;
        Ok(snapshot)
    }

    fn resolve_vision_compute_mode(&self) -> VisionComputeMode {
        let raw: Option<String> = self
            .vision
            .store()
            .with_read(|conn| {
                conn.query_row(
                    "SELECT value FROM settings WHERE key = 'visionCompute'",
                    params![],
                    |r| r.get(0),
                )
                .optional()
                .map_err(StoreError::from)
            })
            .ok()
            .flatten();
        match raw.as_deref().map(str::trim) {
            Some("cloud") => VisionComputeMode::Cloud,
            Some("local") => VisionComputeMode::Local,
            _ => VisionComputeMode::Auto,
        }
    }

    /// Execute a queued NSFW scan job, reusing cached SQLite verdicts/tags before calling PixAI.
    pub async fn run_scan_job(
        &self,
        job_id: &JobId,
        sha256s: &[String],
    ) -> Result<NsfwScanSummary, VisionError> {
        let clean_shas = normalize_scan_shas(sha256s)?;
        let _inflight_guard = InflightGuard {
            inflight: Arc::clone(&self.inflight),
            shas: clean_shas.clone(),
        };
        let (_, cancel_token) = self.jobs.mark_running(job_id)?;
        let total_usize = clean_shas.len();
        let total = u32::try_from(total_usize).unwrap_or(u32::MAX);
        let mut counters = ScanCounters::default();
        let pending_shas = self.split_cached_and_pending(&clean_shas, &mut counters);

        let _ = self.jobs.update_progress(
            job_id,
            &JobProgressSnapshot::NsfwScan {
                current: counters.scanned as usize,
                total: total_usize,
            },
        );
        let compute_mode = self.resolve_vision_compute_mode();
        let _ = self.jobs.append_log(
            job_id,
            "info",
            &format!(
                "NSFW scan: {} total ({} cached, {} pending, mode={compute_mode:?})",
                total_usize,
                counters.scanned,
                pending_shas.len()
            ),
        );

        let cloud_tagged = if !pending_shas.is_empty() && compute_mode != VisionComputeMode::Local {
            self.run_cloud_nsfw_batch(
                job_id,
                &pending_shas,
                compute_mode,
                total_usize,
                &mut counters,
                &cancel_token,
            )
            .await?
        } else {
            BTreeSet::new()
        };

        let remaining_shas: Vec<String> = pending_shas
            .into_iter()
            .filter(|sha| !cloud_tagged.contains(sha))
            .collect();
        self.run_local_nsfw_batch(
            job_id,
            &remaining_shas,
            total_usize,
            &mut counters,
            &cancel_token,
        )
        .await?;

        if total > 0 && counters.scanned == 0 && counters.failed > 0 {
            let msg = format!(
                "NSFW scan failed for all {}/{total} assets",
                counters.failed
            );
            let _ = self.jobs.fail(job_id, msg.clone());
            return Err(VisionError::Internal(msg));
        }

        let summary = NsfwScanSummary {
            job_id: Some(job_id.clone()),
            total,
            scanned: counters.scanned,
            nsfw_count: counters.nsfw_count,
            safe_count: counters.safe_count,
            failed: counters.failed,
        };
        let _ = self.jobs.append_log(
            job_id,
            "info",
            &format!(
                "NSFW scan finished: {}/{total} scanned ({} nsfw, {} safe, {} failed)",
                counters.scanned, counters.nsfw_count, counters.safe_count, counters.failed
            ),
        );
        let _ = self
            .jobs
            .complete(job_id, Some(&JobResultPayload::NsfwScan(summary.clone())));
        Ok(summary)
    }

    fn split_cached_and_pending(
        &self,
        clean_shas: &[String],
        counters: &mut ScanCounters,
    ) -> Vec<String> {
        let mut pending = Vec::new();
        for sha in clean_shas {
            if let Ok(Some(verdict)) = self.vision.resolve_authoritative_nsfw(sha) {
                counters.record_verdict(verdict.is_nsfw);
            } else {
                pending.push(sha.clone());
            }
        }
        pending
    }

    async fn run_cloud_nsfw_batch(
        &self,
        job_id: &JobId,
        pending_shas: &[String],
        compute_mode: VisionComputeMode,
        total_usize: usize,
        counters: &mut ScanCounters,
        cancel_token: &CancellationToken,
    ) -> Result<BTreeSet<String>, VisionError> {
        let jobs_log = self.jobs.clone();
        let log_job_id = job_id.clone();
        let log_cb: LogCallback = Arc::new(move |msg: String| {
            let _ = jobs_log.append_log(&log_job_id, "info", &msg);
        });
        match self
            .vision
            .tag_assets_cloud_batch(
                &Principal::Owner,
                pending_shas,
                Some(PIXAI_SCAN_RAW_THRESHOLD),
                compute_mode,
                Some(log_cb),
                cancel_token.clone(),
            )
            .await
        {
            Ok((session, tagged, fallback_reason)) => {
                for sha in &tagged {
                    let is_nsfw = self
                        .vision
                        .resolve_authoritative_nsfw(sha)
                        .ok()
                        .flatten()
                        .is_some_and(|v| v.is_nsfw);
                    counters.record_verdict(is_nsfw);
                }
                if !tagged.is_empty() {
                    let _ = self.jobs.append_log(
                        job_id,
                        "info",
                        &format!(
                            "NSFW scan: Colab GPU ({}) tagged {} asset(s)",
                            session.as_deref().unwrap_or("colab"),
                            tagged.len()
                        ),
                    );
                    let _ = self.jobs.update_progress(
                        job_id,
                        &JobProgressSnapshot::NsfwScan {
                            current: counters.done(),
                            total: total_usize,
                        },
                    );
                }
                if let Some(reason) = fallback_reason {
                    let _ = self.jobs.append_log(
                        job_id,
                        "warn",
                        &format!(
                            "NSFW scan: Colab unavailable ({reason}); falling back to local GPU/CPU"
                        ),
                    );
                }
                Ok(tagged)
            }
            Err(err) if err.is_cancelled() || cancel_token.is_cancelled() => {
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("NSFW scan cancelled"));
                Err(VisionError::Cancelled)
            }
            Err(err) => {
                let msg = err.to_string();
                let _ = self.jobs.append_log(job_id, "error", &msg);
                let _ = self.jobs.fail(job_id, msg);
                Err(err)
            }
        }
    }

    async fn ensure_local_pixai_models(
        &self,
        job_id: &JobId,
        cancel_token: &CancellationToken,
    ) -> Result<(PathBuf, PathBuf), VisionError> {
        let _ = self.jobs.append_log(
            job_id,
            "info",
            "Ensuring local PixAI ONNX + config models...",
        );
        let model_path = self
            .vision
            .ensure_model_path(MODEL_PIXAI_ONNX, cancel_token.clone())
            .await?;
        let config_path = self
            .vision
            .ensure_model_path(MODEL_PIXAI_CONFIG, cancel_token.clone())
            .await?;
        Ok((model_path, config_path))
    }

    async fn run_local_nsfw_batch(
        &self,
        job_id: &JobId,
        remaining_shas: &[String],
        total_usize: usize,
        counters: &mut ScanCounters,
        cancel_token: &CancellationToken,
    ) -> Result<(), VisionError> {
        if remaining_shas.is_empty() {
            return Ok(());
        }
        let pixai_models = match self.ensure_local_pixai_models(job_id, cancel_token).await {
            Ok(pair) => Some(pair),
            Err(VisionError::Cancelled) => {
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("NSFW scan cancelled"));
                return Err(VisionError::Cancelled);
            }
            Err(err) => {
                let msg = format!("Failed to prepare PixAI models for NSFW scan: {err}");
                let _ = self.jobs.append_log(job_id, "error", &msg);
                let _ = self.jobs.fail(job_id, msg);
                return Err(err);
            }
        };
        for raw_sha in remaining_shas {
            if cancel_token.is_cancelled() {
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("NSFW scan cancelled"));
                return Err(VisionError::Cancelled);
            }
            match self
                .scan_one(job_id, raw_sha, pixai_models.as_ref(), cancel_token)
                .await
            {
                ScanOutcome::Nsfw => counters.record_verdict(true),
                ScanOutcome::Safe => counters.record_verdict(false),
                ScanOutcome::Failed => counters.failed += 1,
                ScanOutcome::Cancelled => {
                    let _ = self
                        .jobs
                        .mark_cancelled(job_id, Some("NSFW scan cancelled"));
                    return Err(VisionError::Cancelled);
                }
            }
            let done = counters.done();
            let _ = self.jobs.update_progress(
                job_id,
                &JobProgressSnapshot::NsfwScan {
                    current: done,
                    total: total_usize,
                },
            );
            let _ = self.jobs.append_log(
                job_id,
                "info",
                &format!("Local NSFW scan {done}/{total_usize}"),
            );
        }
        Ok(())
    }

    async fn scan_one(
        &self,
        job_id: &JobId,
        raw_sha: &str,
        pixai_models: Option<&(PathBuf, PathBuf)>,
        cancel_token: &CancellationToken,
    ) -> ScanOutcome {
        let Ok(valid_sha) = validate_sha256(raw_sha) else {
            return ScanOutcome::Failed;
        };

        // 1. Reuse authoritative persisted verdicts (excluding heuristic fast_visual) or SQLite tags.
        if let Ok(Some(verdict)) = self.vision.resolve_authoritative_nsfw(valid_sha) {
            return if verdict.is_nsfw {
                ScanOutcome::Nsfw
            } else {
                ScanOutcome::Safe
            };
        }

        // 2. Dispatch to warm vision-worker when local PixAI models are installed.
        let Some((model_path, config_path)) = pixai_models else {
            let _ = self.jobs.append_log(
                job_id,
                "warn",
                &format!("Skipped {valid_sha}: PixAI models not installed"),
            );
            return ScanOutcome::Failed;
        };
        let Ok(image_path) = self.vision.assets().blob_disk_path(valid_sha) else {
            return ScanOutcome::Failed;
        };
        if !image_path.is_file() {
            return ScanOutcome::Failed;
        }

        match self
            .vision
            .workers()
            .tag(
                VisionTagParams {
                    image_path: image_path.to_string_lossy().into_owned(),
                    model_path: model_path.to_string_lossy().into_owned(),
                    config_path: config_path.to_string_lossy().into_owned(),
                    raw_threshold: Some(PIXAI_SCAN_RAW_THRESHOLD),
                    prefer_gpu: Some(true),
                    allow_directml: Some(true),
                },
                cancel_token.clone(),
            )
            .await
        {
            Ok(tag_res) => match self
                .vision
                .persist_categories_and_nsfw(valid_sha, &tag_res.categories)
            {
                Ok(Some(verdict)) if verdict.is_nsfw => ScanOutcome::Nsfw,
                Ok(_) => ScanOutcome::Safe,
                Err(_) => ScanOutcome::Failed,
            },
            Err(err) if err.is_cancelled() => ScanOutcome::Cancelled,
            Err(err) => {
                let _ = self.jobs.append_log(
                    job_id,
                    "warn",
                    &format!("Failed scanning {valid_sha}: {err}"),
                );
                ScanOutcome::Failed
            }
        }
    }
}

#[derive(Default)]
struct ScanCounters {
    scanned: u32,
    nsfw_count: u32,
    safe_count: u32,
    failed: u32,
}

impl ScanCounters {
    fn record_verdict(&mut self, is_nsfw: bool) {
        self.scanned += 1;
        if is_nsfw {
            self.nsfw_count += 1;
        } else {
            self.safe_count += 1;
        }
    }

    fn done(&self) -> usize {
        self.scanned as usize + self.failed as usize
    }
}
