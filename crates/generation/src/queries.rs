use std::time::Duration;

use chrono::Utc;
use workbench_auth::{AuthError, EffectiveScope};
use workbench_contracts::{
    AccessLevel, AgentCapability, BatchSummary, CancelBatchResponse, JobId, JobSnapshot, JobStatus,
    Principal, ResourceKind, ResourceRef, RunDetail, RunOutputDto, RunParamsSnapshot, RunSummary,
};
use workbench_platform::store::{OptionalExtension, StoreError, params};

use crate::error::GenerationError;
use crate::service::GenerationService;
use crate::store_batches::{
    fetch_batch_summary, fetch_recent_batch_summaries, fetch_recent_batch_summaries_for_grants,
    reset_batch_items_for_resume,
};
use crate::store_runs::{
    StoredRunOutputRow, StoredRunRow, delete_run_row, fetch_run_row, list_run_rows_with_outputs,
    list_run_summaries,
};

const MEDIA_URL_TTL: Duration = Duration::from_mins(15);

impl GenerationService {
    pub fn get_batch(
        &self,
        principal: &Principal,
        batch_id: &str,
    ) -> Result<BatchSummary, GenerationError> {
        let (summary, _) = fetch_batch_summary(self.store(), batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;
        if !principal.is_owner() {
            if summary.collection_id.is_empty() {
                self.auth().check_access(
                    principal,
                    ResourceKind::Run,
                    &summary.id,
                    AccessLevel::Read,
                )?;
            } else {
                self.auth().check_access(
                    principal,
                    ResourceKind::Collection,
                    &summary.collection_id,
                    AccessLevel::Read,
                )?;
            }
        }
        Ok(summary)
    }

    pub fn list_runs(
        &self,
        principal: &Principal,
        limit: usize,
    ) -> Result<Vec<RunSummary>, GenerationError> {
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::RunRead)
            && !principal.has_capability(AgentCapability::RunSubmit)
        {
            return Err(GenerationError::Auth(AuthError::Forbidden(
                "Agent lacks RunRead capability".to_owned(),
            )));
        }
        let allowed = self
            .auth()
            .granted_resource_ids(principal, ResourceKind::Run)?;
        list_run_summaries(self.store(), allowed.as_deref(), limit)
    }

    pub fn get_run(
        &self,
        principal: &Principal,
        submission_id: &str,
    ) -> Result<RunDetail, GenerationError> {
        let scope = self.auth().check_access(
            principal,
            ResourceKind::Run,
            submission_id,
            AccessLevel::Read,
        )?;
        self.build_run_detail(submission_id, &scope)
    }

    pub fn download_run_output(
        &self,
        principal: &Principal,
        submission_id: &str,
        position: u32,
    ) -> Result<(Vec<u8>, String), GenerationError> {
        let scope = self.auth().check_access(
            principal,
            ResourceKind::Run,
            submission_id,
            AccessLevel::Read,
        )?;
        let (_, outputs) = fetch_run_row(self.store(), submission_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("run '{submission_id}'")))?;
        let target_out = outputs
            .into_iter()
            .find(|o| o.position == position)
            .ok_or_else(|| {
                GenerationError::NotFound(format!("run '{submission_id}' output #{position}"))
            })?;
        let sha = target_out.asset_sha256.ok_or_else(|| {
            GenerationError::NotFound(format!("output #{position} has no archived asset"))
        })?;
        if scope.is_owner {
            Ok(self.assets().read_bytes(&Principal::Owner, &sha)?)
        } else {
            Ok(self.assets().read_bytes_signed(&sha, scope.media_policy)?)
        }
    }

    pub(crate) fn build_run_detail(
        &self,
        submission_id: &str,
        scope: &EffectiveScope,
    ) -> Result<RunDetail, GenerationError> {
        let (row, outputs) = fetch_run_row(self.store(), submission_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("run '{submission_id}'")))?;
        self.assemble_run_detail(row, outputs, scope)
    }

    fn assemble_run_detail(
        &self,
        row: StoredRunRow,
        outputs: Vec<StoredRunOutputRow>,
        scope: &EffectiveScope,
    ) -> Result<RunDetail, GenerationError> {
        let params: Option<RunParamsSnapshot> =
            decode_run_params(&row.submission_id, &row.params_json)?;

        let mut any_redacted = false;
        let mut dto_outputs = Vec::with_capacity(outputs.len());
        for out in outputs {
            let nsfw_verdict = out.nsfw;
            let is_nsfw = nsfw_verdict.as_ref().is_some_and(|v| v.is_nsfw);
            let can_view = scope.can_read_image_bytes(is_nsfw);
            if !can_view {
                any_redacted = true;
            }
            let (media_url, thumb_url) = if can_view && let Some(sha) = out.asset_sha256.as_deref()
            {
                let media = self.signer().sign_media_path(
                    &format!("/api/media/blob/{sha}"),
                    sha,
                    scope.media_policy,
                    MEDIA_URL_TTL,
                )?;
                let thumb = self.signer().sign_media_path(
                    &format!("/api/media/thumb/{sha}"),
                    sha,
                    scope.media_policy,
                    MEDIA_URL_TTL,
                )?;
                (Some(media), Some(thumb))
            } else {
                (None, None)
            };

            let stage = out.stage;
            dto_outputs.push(RunOutputDto {
                position: out.position,
                node_execution_id: out.node_execution_id,
                image_type: out.image_type,
                filename: out.filename,
                subfolder: out.subfolder,
                stage: stage.clone(),
                asset_sha256: out.asset_sha256,
                width: out.width,
                height: out.height,
                size_bytes: out.size_bytes,
                nsfw: if can_view && stage != "pose" {
                    nsfw_verdict
                } else {
                    None
                },
                redacted: !can_view,
                media_url,
                thumb_url,
            });
        }

        let summary = RunSummary {
            submission_id: row.submission_id,
            instance_kind: row.instance_kind,
            instance_name: row.instance_name,
            workflow_id: row.workflow_id,
            state: row.state,
            title: row.title,
            output_count: u32::try_from(dto_outputs.len()).unwrap_or(u32::MAX),
            created_at: row.created_at,
            updated_at: row.updated_at,
        };
        Ok(RunDetail {
            summary,
            positive: row.positive,
            negative: row.negative,
            params,
            outputs: dto_outputs,
            redacted: any_redacted,
        })
    }

    pub fn list_run_details(
        &self,
        principal: &Principal,
        limit: usize,
    ) -> Result<Vec<RunDetail>, GenerationError> {
        if !principal.is_owner()
            && !principal.has_capability(AgentCapability::RunRead)
            && !principal.has_capability(AgentCapability::RunSubmit)
        {
            return Err(GenerationError::Auth(AuthError::Forbidden(
                "Agent lacks RunRead capability".to_owned(),
            )));
        }
        let allowed = self
            .auth()
            .granted_resource_ids(principal, ResourceKind::Run)?;
        let rows = list_run_rows_with_outputs(self.store(), allowed.as_deref(), limit)?;
        let mut details = Vec::with_capacity(rows.len());
        for (row, outputs) in rows {
            let scope = if principal.is_owner() {
                EffectiveScope::owner()
            } else {
                self.auth().check_access(
                    principal,
                    ResourceKind::Run,
                    &row.submission_id,
                    AccessLevel::Read,
                )?
            };
            details.push(self.assemble_run_detail(row, outputs, &scope)?);
        }
        Ok(details)
    }

    pub fn delete_run(
        &self,
        principal: &Principal,
        submission_id: &str,
    ) -> Result<bool, GenerationError> {
        if !principal.is_owner() {
            return Err(GenerationError::Auth(AuthError::Forbidden(
                "Only Owner may delete run history records".to_owned(),
            )));
        }
        delete_run_row(self.store(), submission_id)
    }

    pub fn list_batches(
        &self,
        principal: &Principal,
        limit: usize,
    ) -> Result<Vec<BatchSummary>, GenerationError> {
        self.list_batches_filtered(principal, limit, None)
    }

    fn list_batches_filtered(
        &self,
        principal: &Principal,
        limit: usize,
        kind_filter: Option<&str>,
    ) -> Result<Vec<BatchSummary>, GenerationError> {
        if principal.is_owner() {
            return fetch_recent_batch_summaries(self.store(), limit, kind_filter);
        }
        if !principal.has_capability(AgentCapability::RunRead)
            && !principal.has_capability(AgentCapability::RunSubmit)
        {
            return Err(GenerationError::Auth(AuthError::Forbidden(
                "Agent lacks RunRead capability".to_owned(),
            )));
        }
        let allowed_runs = self
            .auth()
            .granted_resource_ids(principal, ResourceKind::Run)?
            .unwrap_or_default();
        let can_read_collections = principal.has_capability(AgentCapability::SceneRead)
            || principal.has_capability(AgentCapability::ScenePropose)
            || principal.has_capability(AgentCapability::SceneWrite);
        let allowed_collections = if can_read_collections {
            self.auth()
                .granted_resource_ids(principal, ResourceKind::Collection)?
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        fetch_recent_batch_summaries_for_grants(
            self.store(),
            limit,
            kind_filter,
            &allowed_runs,
            &allowed_collections,
        )
    }

    pub fn current_batch(
        &self,
        principal: &Principal,
    ) -> Result<Option<BatchSummary>, GenerationError> {
        let singles = self.list_batches_filtered(principal, 20, Some("single"))?;
        if let Some(active) = singles.iter().find(|b| {
            b.items
                .iter()
                .any(|i| matches!(i.status.as_str(), "queued" | "submitting" | "running"))
        }) {
            return Ok(Some(active.clone()));
        }
        Ok(singles.into_iter().next())
    }

    pub fn cancel_batch(
        &self,
        principal: &Principal,
        batch_id: &str,
    ) -> Result<CancelBatchResponse, GenerationError> {
        let (summary, _) = fetch_batch_summary(self.store(), batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;

        if !principal.is_owner() {
            if summary.collection_id.is_empty() {
                self.auth().check_access(
                    principal,
                    ResourceKind::Run,
                    &summary.id,
                    AccessLevel::Run,
                )?;
            } else {
                self.auth().check_access(
                    principal,
                    ResourceKind::Collection,
                    &summary.collection_id,
                    AccessLevel::Run,
                )?;
            }
        }

        let latest_job: Option<(String, String, String)> = self.store().with_read(|conn| {
            conn.query_row(
                "SELECT id, origin_principal_id, status FROM jobs \
                 WHERE kind = 'studioBatch' AND json_extract(payload_json, '$.batchId') = ?1 \
                 ORDER BY created_at DESC, id DESC LIMIT 1",
                params![batch_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(StoreError::from)
        })?;

        if !principal.is_owner() {
            match latest_job.as_ref() {
                Some((_, origin_id, _)) if origin_id == principal.id() => {}
                _ => {
                    return Err(GenerationError::Auth(AuthError::Forbidden(
                        "Agent may only cancel batches it originated".to_owned(),
                    )));
                }
            }
        }

        let (cancelled_job, job_cancelled) = match latest_job {
            Some((jid, _, ref status))
                if !matches!(status.as_str(), "succeeded" | "failed" | "cancelled") =>
            {
                let snap = self.jobs().cancel(&JobId::from(jid))?;
                let did_cancel =
                    matches!(snap.status, JobStatus::Cancelling | JobStatus::Cancelled);
                (Some(snap), did_cancel)
            }
            _ => (None, false),
        };

        let now_str = Utc::now().to_rfc3339();
        let updated_items: usize = self.store().with_write(|tx| {
            let rows = tx
                .execute(
                    "UPDATE batch_items SET status = 'cancelled', error = 'Cancelled' \
                     WHERE batch_id = ?1 AND status IN ('queued', 'submitting', 'running')",
                    params![batch_id],
                )
                .map_err(StoreError::from)?;
            if rows > 0 {
                tx.execute(
                    "UPDATE batches SET updated_at = ?1 WHERE id = ?2",
                    params![&now_str, batch_id],
                )
                .map_err(StoreError::from)?;
            }
            Ok::<_, StoreError>(rows)
        })?;

        let (updated_batch, _) = fetch_batch_summary(self.store(), batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;

        Ok(CancelBatchResponse {
            batch_id: batch_id.to_owned(),
            cancelled: job_cancelled || updated_items > 0,
            job: cancelled_job,
            batch: updated_batch,
        })
    }

    pub fn resume_batch(
        &self,
        principal: &Principal,
        batch_id: &str,
    ) -> Result<(BatchSummary, JobSnapshot), GenerationError> {
        let (summary, _) = fetch_batch_summary(self.store(), batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;

        let resource_ref = if summary.collection_id.is_empty() {
            if !principal.is_owner() {
                self.auth().check_access(
                    principal,
                    ResourceKind::Run,
                    &summary.id,
                    AccessLevel::Run,
                )?;
            }
            ResourceRef {
                kind: ResourceKind::Run,
                id: summary.id.clone(),
            }
        } else {
            if !principal.is_owner() {
                self.auth().check_access(
                    principal,
                    ResourceKind::Collection,
                    &summary.collection_id,
                    AccessLevel::Run,
                )?;
            }
            ResourceRef {
                kind: ResourceKind::Collection,
                id: summary.collection_id.clone(),
            }
        };

        let reset_count = reset_batch_items_for_resume(self.store(), batch_id)?;
        let requires_approval = !principal.is_owner() && reset_count > 1;
        let job = self.enqueue_batch_job(
            principal,
            batch_id,
            &summary.title,
            requires_approval,
            Some(resource_ref),
        )?;
        let (updated, _) = fetch_batch_summary(self.store(), batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;
        Ok((updated, job))
    }
}

fn decode_run_params(
    submission_id: &str,
    raw: &str,
) -> Result<Option<RunParamsSnapshot>, GenerationError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "{}" || trimmed == "null" {
        return Ok(None);
    }
    serde_json::from_str::<RunParamsSnapshot>(trimmed)
        .map(Some)
        .map_err(|err| {
            GenerationError::Store(StoreError::InvalidData(format!(
                "runs.params_json for '{submission_id}': {err}"
            )))
        })
}
