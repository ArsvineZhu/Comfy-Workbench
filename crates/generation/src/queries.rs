use std::time::Duration;

use serde_json::{Map, Value};
use workbench_auth::{AuthError, EffectiveScope};
use workbench_contracts::{
    AccessLevel, AgentCapability, BatchSummary, Principal, ResourceKind, RunDetail, RunOutputDto,
    RunSummary,
};

use crate::error::GenerationError;
use crate::service::GenerationService;
use crate::store_batches::fetch_batch_summary;
use crate::store_runs::{fetch_run_row, list_run_summaries};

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
        let params: Value =
            serde_json::from_str(&row.params_json).unwrap_or_else(|_| Value::Object(Map::new()));

        let mut any_redacted = false;
        let mut dto_outputs = Vec::with_capacity(outputs.len());
        for out in outputs {
            let is_nsfw = match out.asset_sha256.as_deref() {
                Some(sha) => self.assets().is_nsfw(sha).unwrap_or(false),
                None => false,
            };
            let can_view = scope.can_read_image_bytes(is_nsfw);
            if !can_view {
                any_redacted = true;
            }
            let (media_url, thumb_url) = if can_view && let Some(sha) = out.asset_sha256.as_deref()
            {
                let media = self.signer().sign_media_path(
                    &format!("/api/v2/assets/{sha}/bytes"),
                    sha,
                    scope.media_policy,
                    MEDIA_URL_TTL,
                )?;
                let thumb = self.signer().sign_media_path(
                    &format!("/api/v2/assets/{sha}/thumb"),
                    sha,
                    scope.media_policy,
                    MEDIA_URL_TTL,
                )?;
                (Some(media), Some(thumb))
            } else {
                (None, None)
            };

            dto_outputs.push(RunOutputDto {
                position: out.position,
                node_execution_id: out.node_execution_id,
                image_type: out.image_type,
                filename: out.filename,
                subfolder: out.subfolder,
                stage: out.stage,
                asset_sha256: out.asset_sha256,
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
}
