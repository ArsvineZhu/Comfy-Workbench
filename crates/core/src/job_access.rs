use std::collections::HashSet;

use workbench_contracts::{
    AccessLevel, AgentCapability, AgentProposalPatch, AgentProposalStatus, ApiError,
    ApplyProposalResponse, DomainEvent, ErrorCode, JobId, JobLogEntry, JobSnapshot, Principal,
    ResourceKind, ResourceRef, Sensitivity,
};
use workbench_workflows::StoredCollection;

use crate::AppServices;

pub fn require_meta_read(principal: &Principal) -> Result<(), ApiError> {
    if principal.is_owner() || principal.has_capability(AgentCapability::MetaRead) {
        Ok(())
    } else {
        Err(ApiError::new(
            ErrorCode::Forbidden,
            format!("Agent '{}' lacks MetaRead capability", principal.id()),
        ))
    }
}

pub fn require_owner(principal: &Principal) -> Result<(), ApiError> {
    if principal.is_owner() {
        Ok(())
    } else {
        Err(ApiError::new(
            ErrorCode::Forbidden,
            "Owner privileges are required for this operation",
        ))
    }
}

impl AppServices {
    pub fn emit_collection_updated(&self, stored: &StoredCollection) {
        self.events.publish(
            Some(ResourceRef {
                kind: ResourceKind::Collection,
                id: stored.collection.id.clone(),
            }),
            Sensitivity::UserContent,
            DomainEvent::CollectionUpdated {
                collection_id: stored.collection.id.clone(),
                revision: stored.revision.clone(),
                updated_at: stored.updated_at,
            },
        );
    }

    pub fn can_view_job_details(
        &self,
        principal: &Principal,
        job: &JobSnapshot,
        resource_ref: Option<&ResourceRef>,
    ) -> bool {
        if principal.is_owner() {
            return true;
        }
        match resource_ref {
            Some(res) => self
                .auth
                .check_access(principal, res.kind, &res.id, AccessLevel::Read)
                .is_ok(),
            None => job.origin_principal_id == principal.id(),
        }
    }

    fn sanitize_job_with_ref(
        &self,
        principal: &Principal,
        mut job: JobSnapshot,
        resource_ref: Option<&ResourceRef>,
    ) -> (JobSnapshot, bool) {
        if self.can_view_job_details(principal, &job, resource_ref) {
            return (job, false);
        }
        job.result = None;
        job.pending_prompt = None;
        job.error = job.error.map(|_| "[redacted]".to_owned());
        (job, true)
    }

    /// Principal-scoped job listing shared by HTTP and MCP (single SQL query, consistent
    /// `MetaRead` enforcement, zero raw SQL in transports).
    pub fn list_jobs_for(
        &self,
        principal: &Principal,
        limit: usize,
    ) -> Result<(Vec<JobSnapshot>, bool), ApiError> {
        require_meta_read(principal)?;
        let raw_jobs = self
            .jobs
            .list_with_refs(limit)
            .map_err(|e| e.to_api_error())?;
        let mut any_redacted = false;
        let jobs = raw_jobs
            .into_iter()
            .map(|(job, rref)| {
                let (clean, redacted) = self.sanitize_job_with_ref(principal, job, rref.as_ref());
                any_redacted |= redacted;
                clean
            })
            .collect();
        Ok((jobs, any_redacted))
    }

    /// Principal-scoped single job lookup shared by HTTP and MCP:
    /// requires `MetaRead`, rejects ungranted Agents on resource-bound jobs with
    /// `GRANT_REQUIRED`/`FORBIDDEN`, and redacts unrelated non-resource jobs.
    pub fn get_job_for(
        &self,
        principal: &Principal,
        job_id: &JobId,
    ) -> Result<(JobSnapshot, Option<ResourceRef>, bool), ApiError> {
        require_meta_read(principal)?;
        let Some((job, rref)) = self
            .jobs
            .snapshot_with_ref(job_id)
            .map_err(|e| e.to_api_error())?
        else {
            return Err(ApiError::new(
                ErrorCode::NotFound,
                format!("job '{}'", job_id.as_str()),
            ));
        };
        if !principal.is_owner()
            && let Some(res) = rref.as_ref()
        {
            self.auth
                .check_access(principal, res.kind, &res.id, AccessLevel::Read)
                .map_err(|e| e.to_api_error())?;
        }
        let (clean, redacted) = self.sanitize_job_with_ref(principal, job, rref.as_ref());
        Ok((clean, rref, redacted))
    }

    pub fn get_job_logs_for(
        &self,
        principal: &Principal,
        job_id: &JobId,
        since: i64,
    ) -> Result<Vec<JobLogEntry>, ApiError> {
        require_meta_read(principal)?;
        let Some((job, rref)) = self
            .jobs
            .snapshot_with_ref(job_id)
            .map_err(|e| e.to_api_error())?
        else {
            return Err(ApiError::new(
                ErrorCode::NotFound,
                format!("job '{}'", job_id.as_str()),
            ));
        };
        if !self.can_view_job_details(principal, &job, rref.as_ref()) {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "Agent lacks permission to inspect logs for this job",
            ));
        }
        self.jobs
            .logs_since(job_id, since)
            .map_err(|e| e.to_api_error())
    }

    pub fn cancel_job_for(
        &self,
        principal: &Principal,
        job_id: &JobId,
    ) -> Result<JobSnapshot, ApiError> {
        let Some(existing) = self.jobs.snapshot(job_id).map_err(|e| e.to_api_error())? else {
            return Err(ApiError::new(
                ErrorCode::NotFound,
                format!("job '{}'", job_id.as_str()),
            ));
        };
        if !principal.is_owner() && existing.origin_principal_id != principal.id() {
            return Err(ApiError::new(
                ErrorCode::Forbidden,
                "Agent may only cancel jobs it originated",
            ));
        }
        self.jobs.cancel(job_id).map_err(|e| e.to_api_error())
    }

    /// Atomically applies a pending `AgentProposal` to its owning domain aggregate.
    /// Rejects unsupported or mismatched `(resource_kind, patch)` variants with `BadRequest`
    /// instead of marking unapplied proposals `Applied`.
    pub fn apply_proposal(
        &self,
        principal: &Principal,
        proposal_id: &str,
    ) -> Result<ApplyProposalResponse, ApiError> {
        require_owner(principal)?;
        let prop = self
            .auth
            .get_proposal(proposal_id)
            .map_err(|e| e.to_api_error())?
            .ok_or_else(|| {
                ApiError::new(ErrorCode::NotFound, format!("proposal '{proposal_id}'"))
            })?;
        if prop.status != AgentProposalStatus::Pending {
            return Err(ApiError::new(
                ErrorCode::Conflict,
                format!(
                    "proposal '{proposal_id}' is already resolved ({:?})",
                    prop.status
                ),
            ));
        }

        match (&prop.resource_kind, &prop.patch) {
            (ResourceKind::LoraProject, AgentProposalPatch::SetCaptionOverride { .. }) => {
                let proposal = self
                    .training
                    .apply_caption_proposal(principal, proposal_id)
                    .map_err(|e| e.to_api_error())?;
                Ok(ApplyProposalResponse {
                    proposal,
                    collection: None,
                })
            }
            (
                ResourceKind::Collection | ResourceKind::Scene,
                AgentProposalPatch::PatchScene { .. },
            ) => {
                let (proposal, stored) = self
                    .workflows
                    .apply_scene_proposal(principal, proposal_id)
                    .map_err(|e| e.to_api_error())?;
                self.emit_collection_updated(&stored);
                Ok(ApplyProposalResponse {
                    proposal,
                    collection: Some(stored),
                })
            }
            _ => Err(ApiError::new(
                ErrorCode::BadRequest,
                format!(
                    "unsupported proposal patch for resource kind {:?}",
                    prop.resource_kind
                ),
            )),
        }
    }

    pub fn apply_proposals_batch(
        &self,
        principal: &Principal,
        proposal_ids: &[String],
    ) -> Result<Vec<String>, ApiError> {
        require_owner(principal)?;
        let mut seen = HashSet::new();
        let mut clean_ids = Vec::with_capacity(proposal_ids.len());
        for raw in proposal_ids {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
                clean_ids.push(trimmed.to_owned());
            }
        }
        if clean_ids.is_empty() {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "proposalIds must not be empty",
            ));
        }
        let mut applied = Vec::with_capacity(clean_ids.len());
        for id in &clean_ids {
            let _ = self.apply_proposal(principal, id)?;
            applied.push(id.clone());
        }
        Ok(applied)
    }
}
