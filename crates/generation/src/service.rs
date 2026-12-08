use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::Value;
use uuid::Uuid;
use workbench_assets::AssetService;
use workbench_auth::{AuthError, AuthService, MediaUrlSigner};
use workbench_contracts::{
    AccessLevel, AgentCapability, BatchSummary, DomainEvent, JobId, JobKind, JobSnapshot,
    Principal, ResourceKind, ResourceRef, RunDetail, Sensitivity, SubmitBatchRequest,
    SubmitGenerationRequest,
};
use workbench_platform::events::EventBus;
use workbench_platform::jobs::{EnqueueJobRequest, JobScheduler};
use workbench_platform::network::NetworkHub;
use workbench_platform::store::StudioStore;

use crate::comfy_client::{
    ComfyClient, ComfyTarget, extract_history_outputs, validate_loopback_url,
};
use crate::error::GenerationError;
use crate::runner::StoredSceneRequest;
use crate::store_batches::{
    BatchExecutionState, NewBatchInput, NewBatchItemInput, fetch_batch_summary, insert_batch,
    load_batch_execution_state,
};
use crate::store_runs::{list_unreconciled_runs, update_run_and_item_state};
use crate::ws_bridge::ComfyWsBridge;

const DEFAULT_RUN_WAIT_TIMEOUT: Duration = Duration::from_mins(10);

#[derive(Clone)]
pub struct GenerationService {
    store: StudioStore,
    auth: AuthService,
    assets: AssetService,
    jobs: JobScheduler,
    events: EventBus,
    signer: MediaUrlSigner,
    comfy: ComfyClient,
    ws: ComfyWsBridge,
    run_wait_timeout: Duration,
}

impl GenerationService {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        store: StudioStore,
        auth: AuthService,
        assets: AssetService,
        jobs: JobScheduler,
        events: EventBus,
        signer: MediaUrlSigner,
        network: NetworkHub,
    ) -> Self {
        let comfy = ComfyClient::new(network);
        let ws = ComfyWsBridge::new(comfy.client_id(), events.clone());
        Self {
            store,
            auth,
            assets,
            jobs,
            events,
            signer,
            comfy,
            ws,
            run_wait_timeout: DEFAULT_RUN_WAIT_TIMEOUT,
        }
    }

    pub fn with_run_wait_timeout(mut self, timeout: Duration) -> Self {
        self.run_wait_timeout = timeout;
        self
    }

    pub fn comfy_client(&self) -> &ComfyClient {
        &self.comfy
    }

    pub(crate) fn store(&self) -> &StudioStore {
        &self.store
    }

    pub(crate) fn auth(&self) -> &AuthService {
        &self.auth
    }

    pub(crate) fn assets(&self) -> &AssetService {
        &self.assets
    }

    pub(crate) fn events(&self) -> &EventBus {
        &self.events
    }

    pub(crate) fn signer(&self) -> &MediaUrlSigner {
        &self.signer
    }

    pub(crate) fn ws(&self) -> &ComfyWsBridge {
        &self.ws
    }

    pub(crate) fn run_wait_timeout(&self) -> Duration {
        self.run_wait_timeout
    }

    pub fn submit_single(
        &self,
        principal: &Principal,
        mut target: ComfyTarget,
        workflow: Value,
        req: SubmitGenerationRequest,
    ) -> Result<(BatchSummary, JobSnapshot), GenerationError> {
        target.url = validate_loopback_url(&target.url)?;
        self.authorize_single_submit(principal, &req)?;

        let batch_id = req
            .request_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let collection_id = req.collection_id.clone().unwrap_or_default();
        if let Some((existing, _)) = fetch_batch_summary(&self.store, &batch_id)? {
            if existing.collection_id != collection_id {
                return Err(GenerationError::Conflict(format!(
                    "requestId '{batch_id}' belongs to another collection"
                )));
            }
            let job = self.enqueue_batch_job(
                principal,
                &batch_id,
                &existing.title,
                false,
                Some(ResourceRef {
                    kind: ResourceKind::Run,
                    id: batch_id.clone(),
                }),
            )?;
            return Ok((existing, job));
        }

        let title = req
            .title
            .clone()
            .unwrap_or_else(|| req.workflow_name.trim_end_matches(".json").to_owned());
        let stored_req = StoredSceneRequest {
            positive: req.positive,
            negative: req.negative,
            overrides: req.overrides,
            input_assets: req.input_assets,
            random_seed: req.random_seed,
            seed: req.seed,
            batch_size: req.batch_size,
        };
        let item = NewBatchItemInput {
            id: batch_id.clone(),
            position: 0,
            scene_id: req.scene_id.unwrap_or_default(),
            title: title.clone(),
            workflow_name: req.workflow_name.clone(),
            request_json: serde_json::to_string(&stored_req)?,
            seed: req.seed,
        };
        let mut workflows = BTreeMap::new();
        workflows.insert(req.workflow_name, workflow);
        insert_batch(
            &self.store,
            &NewBatchInput {
                batch_id: &batch_id,
                kind: "single",
                collection_id: &collection_id,
                title: &title,
                target: &target,
                workflows: &workflows,
                items: &[item],
            },
        )?;

        let requires_approval = !principal.is_owner() && req.batch_size.unwrap_or(1) > 4;
        let job = self.enqueue_batch_job(
            principal,
            &batch_id,
            &title,
            requires_approval,
            Some(ResourceRef {
                kind: ResourceKind::Run,
                id: batch_id.clone(),
            }),
        )?;
        let (summary, _) = fetch_batch_summary(&self.store, &batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;
        Ok((summary, job))
    }

    pub fn submit_batch(
        &self,
        principal: &Principal,
        mut target: ComfyTarget,
        workflows: &BTreeMap<String, Value>,
        req: SubmitBatchRequest,
    ) -> Result<(BatchSummary, JobSnapshot), GenerationError> {
        target.url = validate_loopback_url(&target.url)?;
        if req.scenes.is_empty() {
            return Err(GenerationError::InvalidRequest(
                "batch request must include at least one scene".to_owned(),
            ));
        }
        if !principal.is_owner() {
            self.auth.check_access(
                principal,
                ResourceKind::Collection,
                &req.collection_id,
                AccessLevel::Run,
            )?;
        }

        let batch_id = req
            .request_id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        if let Some((existing, _)) = fetch_batch_summary(&self.store, &batch_id)? {
            if existing.collection_id != req.collection_id {
                return Err(GenerationError::Conflict(format!(
                    "requestId '{batch_id}' belongs to another collection"
                )));
            }
            let job = self.enqueue_batch_job(
                principal,
                &batch_id,
                &existing.title,
                false,
                Some(ResourceRef {
                    kind: ResourceKind::Collection,
                    id: req.collection_id,
                }),
            )?;
            return Ok((existing, job));
        }

        let mut items = Vec::with_capacity(req.scenes.len());
        for (idx, scene) in req.scenes.into_iter().enumerate() {
            if !workflows.contains_key(&scene.workflow_name) {
                return Err(GenerationError::NotFound(format!(
                    "workflow '{}'",
                    scene.workflow_name
                )));
            }
            let stored = StoredSceneRequest {
                positive: scene.positive,
                negative: scene.negative,
                overrides: scene.overrides,
                input_assets: scene.input_assets,
                random_seed: scene.random_seed,
                seed: scene.seed,
                batch_size: scene.batch_size,
            };
            items.push(NewBatchItemInput {
                id: Uuid::new_v4().to_string(),
                position: u32::try_from(idx).unwrap_or(u32::MAX),
                scene_id: scene.scene_id,
                title: scene.title,
                workflow_name: scene.workflow_name,
                request_json: serde_json::to_string(&stored)?,
                seed: scene.seed,
            });
        }

        insert_batch(
            &self.store,
            &NewBatchInput {
                batch_id: &batch_id,
                kind: "collection",
                collection_id: &req.collection_id,
                title: &req.title,
                target: &target,
                workflows,
                items: &items,
            },
        )?;

        let requires_approval = !principal.is_owner() && items.len() > 1;
        let job = self.enqueue_batch_job(
            principal,
            &batch_id,
            &req.title,
            requires_approval,
            Some(ResourceRef {
                kind: ResourceKind::Collection,
                id: req.collection_id,
            }),
        )?;
        let (summary, _) = fetch_batch_summary(&self.store, &batch_id)?
            .ok_or_else(|| GenerationError::NotFound(format!("batch '{batch_id}'")))?;
        Ok((summary, job))
    }

    pub async fn execute_batch_job(
        &self,
        job_id: &JobId,
        batch_id: &str,
    ) -> Result<Vec<RunDetail>, GenerationError> {
        let (_, cancel_token) = self.jobs.mark_running(job_id)?;
        let BatchExecutionState {
            target,
            workflows,
            items,
        } = match load_batch_execution_state(&self.store, batch_id) {
            Ok(state) => state,
            Err(err) => {
                let _ = self.jobs.fail(job_id, err.to_string());
                return Err(err);
            }
        };

        let preview_method = self.comfy.detect_preview_method(&target.url).await;
        let object_info = self.comfy.object_info(&target.url).await.ok();
        let mut completed_runs = Vec::with_capacity(items.len());

        for item in &items {
            if item.status == "succeeded" {
                continue;
            }
            if cancel_token.is_cancelled() {
                let _ = update_run_and_item_state(
                    &self.store,
                    &item.id,
                    Some(batch_id),
                    Some(&item.id),
                    "cancelled",
                    "Cancelled",
                    false,
                );
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("Batch cancelled".to_owned()));
                return Err(GenerationError::Cancelled);
            }

            let Some(workflow_json) = workflows.get(&item.workflow_name) else {
                let err = GenerationError::NotFound(format!("workflow '{}'", item.workflow_name));
                let _ = self.jobs.fail(job_id, err.to_string());
                return Err(err);
            };

            match self
                .execute_single_item(
                    &target,
                    batch_id,
                    item,
                    workflow_json,
                    object_info.as_ref(),
                    preview_method,
                    &cancel_token,
                )
                .await
            {
                Ok(detail) => completed_runs.push(detail),
                Err(GenerationError::Cancelled) => {
                    let _ = self
                        .jobs
                        .mark_cancelled(job_id, Some("Generation cancelled".to_owned()));
                    return Err(GenerationError::Cancelled);
                }
                Err(err) => {
                    let _ = self.jobs.fail(job_id, err.to_string());
                    return Err(err);
                }
            }
        }

        let run_ids: Vec<String> = completed_runs
            .iter()
            .map(|r| r.summary.submission_id.clone())
            .collect();
        let _ = self.jobs.complete(
            job_id,
            Some(&serde_json::json!({ "batchId": batch_id, "runIds": run_ids })),
        );
        Ok(completed_runs)
    }

    /// Reconciles non-terminal / armed runs on server boot against ComfyUI `/history` & `/queue`.
    pub async fn reconcile_on_startup(&self) -> Result<Vec<String>, GenerationError> {
        let pending = list_unreconciled_runs(&self.store)?;
        let mut reconciled = Vec::new();
        for (submission_id, instance_url, batch_id) in pending {
            if let Ok(Some(history_entry)) = self.comfy.history(&instance_url, &submission_id).await
            {
                let outputs = extract_history_outputs(&history_entry);
                let archived = self
                    .archive_outputs(&instance_url, &submission_id, None, &outputs)
                    .await?;
                let updated_at = update_run_and_item_state(
                    &self.store,
                    &submission_id,
                    batch_id.as_deref(),
                    batch_id.as_ref().map(|_| submission_id.as_str()),
                    "succeeded",
                    "",
                    !archived.is_empty(),
                )?;
                self.emit_run_updated(&submission_id, "succeeded", updated_at);
                reconciled.push(submission_id);
                continue;
            }
            if let Ok(queue) = self.comfy.queue(&instance_url).await
                && queue.contains(&submission_id)
            {
                continue;
            }
            let updated_at = update_run_and_item_state(
                &self.store,
                &submission_id,
                batch_id.as_deref(),
                batch_id.as_ref().map(|_| submission_id.as_str()),
                "failed",
                "Interrupted before ComfyUI completion",
                false,
            )?;
            self.emit_run_updated(&submission_id, "failed", updated_at);
            reconciled.push(submission_id);
        }
        Ok(reconciled)
    }

    fn authorize_single_submit(
        &self,
        principal: &Principal,
        req: &SubmitGenerationRequest,
    ) -> Result<(), GenerationError> {
        if principal.is_owner() {
            return Ok(());
        }
        if !principal.has_capability(AgentCapability::RunSubmit) {
            return Err(GenerationError::Auth(AuthError::Forbidden(
                "Agent lacks RunSubmit capability".to_owned(),
            )));
        }
        if let Some(scene_id) = req.scene_id.as_deref().filter(|s| !s.is_empty()) {
            self.auth
                .check_access(principal, ResourceKind::Scene, scene_id, AccessLevel::Run)?;
        } else if let Some(cid) = req.collection_id.as_deref().filter(|s| !s.is_empty()) {
            self.auth
                .check_access(principal, ResourceKind::Collection, cid, AccessLevel::Run)?;
        }
        Ok(())
    }

    pub(crate) fn enqueue_batch_job(
        &self,
        principal: &Principal,
        batch_id: &str,
        title: &str,
        requires_approval: bool,
        resource_ref: Option<ResourceRef>,
    ) -> Result<JobSnapshot, GenerationError> {
        Ok(self.jobs.enqueue(EnqueueJobRequest {
            kind: JobKind::StudioBatch,
            label: format!("Generate {title}"),
            origin_principal_id: principal.id().to_owned(),
            resource_ref,
            payload: serde_json::json!({ "batchId": batch_id }),
            requires_approval,
        })?)
    }

    pub(crate) fn emit_run_updated(
        &self,
        submission_id: &str,
        state: &str,
        updated_at: chrono::DateTime<chrono::Utc>,
    ) {
        self.events.publish(
            Some(ResourceRef {
                kind: ResourceKind::Run,
                id: submission_id.to_owned(),
            }),
            Sensitivity::UserContent,
            DomainEvent::RunUpdated {
                submission_id: submission_id.to_owned(),
                state: state.to_owned(),
                updated_at,
            },
        );
    }
}
