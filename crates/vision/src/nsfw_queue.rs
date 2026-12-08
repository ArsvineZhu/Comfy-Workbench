use std::path::PathBuf;

use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, JobId, JobKind, JobSnapshot, NsfwScanSummary, Principal, ResourceKind,
    VisionTagParams,
};
use workbench_platform::files::validate_sha256;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};

use crate::error::VisionError;
use crate::nsfw_eval::evaluate_tags_nsfw;
use crate::service::{MODEL_PIXAI_CONFIG, MODEL_PIXAI_ONNX, VisionService};
use crate::store_ops::{load_asset_tags, load_nsfw_verdict};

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
}

impl NsfwScanQueue {
    pub fn new(vision: VisionService, jobs: JobScheduler) -> Self {
        Self { vision, jobs }
    }

    /// Enqueue a batch NSFW scan job inside `JobScheduler` after verifying `&Principal` access.
    pub fn enqueue_scan(
        &self,
        principal: &Principal,
        sha256s: &[String],
    ) -> Result<JobSnapshot, VisionError> {
        let mut clean_shas = Vec::with_capacity(sha256s.len());
        for sha in sha256s {
            let valid = validate_sha256(sha)?;
            let _ = self.vision.auth().check_access(
                principal,
                ResourceKind::Asset,
                valid,
                AccessLevel::Read,
            )?;
            clean_shas.push(valid.to_owned());
        }

        let snapshot = self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::VisionAnalyze,
            label: format!("NSFW scan ({} assets)", clean_shas.len()),
            origin_principal_id: principal.id().to_owned(),
            resource_ref: None,
            payload: serde_json::json!({ "sha256s": clean_shas }),
            requires_approval: false,
        })?;
        Ok(snapshot)
    }

    /// Execute a queued NSFW scan job, reusing cached SQLite verdicts/tags before calling PixAI.
    pub async fn run_scan_job(
        &self,
        job_id: &JobId,
        sha256s: &[String],
    ) -> Result<NsfwScanSummary, VisionError> {
        let (_, cancel_token) = self.jobs.mark_running(job_id)?;
        let total = u32::try_from(sha256s.len()).unwrap_or(u32::MAX);
        let mut scanned = 0_u32;
        let mut nsfw_count = 0_u32;
        let mut safe_count = 0_u32;
        let mut failed = 0_u32;

        let pixai_models = self
            .vision
            .models()
            .resolve_local_path(MODEL_PIXAI_ONNX)
            .zip(self.vision.models().resolve_local_path(MODEL_PIXAI_CONFIG));

        for (index, raw_sha) in sha256s.iter().enumerate() {
            if cancel_token.is_cancelled() {
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("NSFW scan cancelled".to_owned()));
                return Err(VisionError::Cancelled);
            }
            let _ = self.jobs.update_progress(
                job_id,
                &serde_json::json!({ "current": index + 1, "total": sha256s.len() }),
            );

            match self
                .scan_one(job_id, raw_sha, pixai_models.as_ref(), &cancel_token)
                .await
            {
                ScanOutcome::Nsfw => {
                    scanned += 1;
                    nsfw_count += 1;
                }
                ScanOutcome::Safe => {
                    scanned += 1;
                    safe_count += 1;
                }
                ScanOutcome::Failed => {
                    failed += 1;
                }
                ScanOutcome::Cancelled => {
                    let _ = self
                        .jobs
                        .mark_cancelled(job_id, Some("NSFW scan cancelled".to_owned()));
                    return Err(VisionError::Cancelled);
                }
            }
        }

        let summary = NsfwScanSummary {
            job_id: Some(job_id.clone()),
            total,
            scanned,
            nsfw_count,
            safe_count,
            failed,
        };
        let _ = self
            .jobs
            .complete(job_id, Some(&serde_json::to_value(&summary)?));
        Ok(summary)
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

        // 1. Reuse existing persisted NSFW cache if available.
        if let Ok(Some(verdict)) = load_nsfw_verdict(self.vision.store(), valid_sha) {
            return if verdict.is_nsfw {
                ScanOutcome::Nsfw
            } else {
                ScanOutcome::Safe
            };
        }

        // 2. Reuse existing SQLite asset_tags without spawning a worker call.
        if let Ok(existing_tags) = load_asset_tags(self.vision.store(), valid_sha)
            && !existing_tags.is_empty()
        {
            let flat: Vec<(String, String, f64)> = existing_tags
                .into_iter()
                .map(|t| (t.category, t.tag, t.score))
                .collect();
            if let Some(eval) = evaluate_tags_nsfw(&flat)
                && let Ok(verdict) = self.vision.assets().set_nsfw_verdict(
                    valid_sha,
                    eval.is_nsfw,
                    eval.level,
                    eval.score,
                    eval.source,
                )
            {
                return if verdict.is_nsfw {
                    ScanOutcome::Nsfw
                } else {
                    ScanOutcome::Safe
                };
            }
        }

        // 3. Dispatch to warm vision-worker when local PixAI models are installed.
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
                    prefer_gpu: Some(false),
                    allow_directml: Some(false),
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
            Err(VisionError::Cancelled) => ScanOutcome::Cancelled,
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
