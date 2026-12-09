use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use workbench_auth::EffectiveScope;
use workbench_contracts::{
    DomainEvent, Principal, ResourceKind, ResourceRef, RunDetail, Sensitivity,
};
use workbench_workflows::{
    CompileOptions, RunParamsSnapshotInput, apply_batch_size_override, build_run_params_snapshot,
    compile_workflow, output_stage,
};

use crate::comfy_client::{ComfyOutputRef, ComfyTarget, extract_history_outputs};
use crate::error::GenerationError;
use crate::history_status::{merge_unique_outputs, resolve_history_completion};
use crate::service::GenerationService;
use crate::store_batches::{
    StoredBatchItem, load_batch_workflow_for_item, reconcile_stale_batch_items,
};
use crate::store_runs::{
    NewRunInput, StoredRunOutputRow, arm_item_and_stage_run, list_unreconciled_runs,
    patch_run_params_fields, replace_run_outputs, update_run_and_item_state,
};
use crate::ws_bridge::{ComfyWsEvent, RunWatchGuard};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredSceneRequest {
    pub positive: String,
    pub negative: String,
    pub overrides: BTreeMap<String, Value>,
    pub input_assets: BTreeMap<String, String>,
    pub random_seed: bool,
    pub seed: Option<u64>,
    pub batch_size: Option<u32>,
    #[serde(default)]
    pub collection_id: Option<String>,
    #[serde(default)]
    pub collection_title: Option<String>,
    #[serde(default)]
    pub scene_id: Option<String>,
    #[serde(default)]
    pub scene_title: Option<String>,
}

impl GenerationService {
    fn fail_or_cancel_run(
        &self,
        batch_id: &str,
        item_id: &str,
        started: Instant,
        states: (&str, &str),
        message: &str,
    ) -> Result<(), GenerationError> {
        let dur_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let _ = patch_run_params_fields(self.store(), item_id, None, Some(dur_ms), Some(message));
        let ts = update_run_and_item_state(
            self.store(),
            item_id,
            Some(batch_id),
            Some(item_id),
            states,
            message,
            false,
        )?;
        self.emit_run_updated(item_id, states.0, ts);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn execute_single_item(
        &self,
        target: &ComfyTarget,
        batch_id: &str,
        item: &StoredBatchItem,
        workflow_json: &Value,
        object_info: Option<&Value>,
        preview_method: &str,
        cancel_token: &CancellationToken,
    ) -> Result<RunDetail, GenerationError> {
        let started = Instant::now();
        let (comfy_prompt_id, mut ws_guard) = match self
            .stage_and_submit_item(
                target,
                batch_id,
                item,
                workflow_json,
                object_info,
                preview_method,
            )
            .await
        {
            Ok(pair) => pair,
            Err(err) => {
                let _ = self.fail_or_cancel_run(
                    batch_id,
                    &item.id,
                    started,
                    ("failed", "failed"),
                    &err.to_string(),
                );
                return Err(err);
            }
        };

        let ws_outputs = match self
            .wait_for_ws_completion(&target.url, &comfy_prompt_id, &mut ws_guard, cancel_token)
            .await
        {
            Ok(outputs) => outputs,
            Err(GenerationError::Cancelled) => {
                let _ = self.comfy_client().interrupt(&target.url).await;
                let _ = self
                    .comfy_client()
                    .delete_queue_prompt(&target.url, &comfy_prompt_id)
                    .await;
                self.fail_or_cancel_run(
                    batch_id,
                    &item.id,
                    started,
                    ("interrupted", "cancelled"),
                    "Cancelled by user",
                )?;
                return Err(GenerationError::Cancelled);
            }
            Err(err) => {
                self.fail_or_cancel_run(
                    batch_id,
                    &item.id,
                    started,
                    ("failed", "failed"),
                    &err.to_string(),
                )?;
                return Err(err);
            }
        };

        let mut all_outputs = ws_outputs;
        if let Ok(Some(history_entry)) = self
            .comfy_client()
            .history(&target.url, &comfy_prompt_id)
            .await
        {
            merge_unique_outputs(&mut all_outputs, extract_history_outputs(&history_entry));
        }

        let archived = self
            .archive_outputs(&target.url, &item.id, Some(workflow_json), &all_outputs)
            .await?;
        let dur_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let _ = patch_run_params_fields(self.store(), &item.id, None, Some(dur_ms), None);
        let finished_at = update_run_and_item_state(
            self.store(),
            &item.id,
            Some(batch_id),
            Some(&item.id),
            ("succeeded", "completed"),
            "",
            !archived.is_empty(),
        )?;
        self.emit_run_updated(&item.id, "succeeded", finished_at);
        self.events().publish(
            Some(ResourceRef {
                kind: ResourceKind::Run,
                id: item.id.clone(),
            }),
            Sensitivity::UserContent,
            DomainEvent::BatchStatusChanged {
                batch_id: batch_id.to_owned(),
                updated_at: finished_at,
                output_changed: !archived.is_empty(),
            },
        );
        self.build_run_detail(&item.id, &EffectiveScope::owner())
    }

    async fn stage_input_assets_on_target(
        &self,
        target_url: &str,
        req: &mut StoredSceneRequest,
    ) -> Result<(), GenerationError> {
        for (binding, sha) in &req.input_assets {
            let trimmed_sha = sha.trim();
            if trimmed_sha.is_empty() {
                continue;
            }
            let (bytes, mime) = self.assets().read_bytes(&Principal::Owner, trimmed_sha)?;
            let ext = match mime.as_str() {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                _ => "png",
            };
            let filename = format!("wb_{}.{ext}", &trimmed_sha[..16.min(trimmed_sha.len())]);
            let uploaded = self
                .comfy_client()
                .upload_image(target_url, &filename, bytes, &mime, "", true)
                .await?;
            let remote_name = uploaded
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&filename);
            req.overrides
                .insert(binding.clone(), Value::String(remote_name.to_owned()));
        }
        Ok(())
    }

    async fn stage_and_submit_item(
        &self,
        target: &ComfyTarget,
        batch_id: &str,
        item: &StoredBatchItem,
        workflow_json: &Value,
        object_info: Option<&Value>,
        preview_method: &str,
    ) -> Result<(String, RunWatchGuard), GenerationError> {
        let mut req: StoredSceneRequest = serde_json::from_str(&item.request_json)?;
        self.stage_input_assets_on_target(&target.url, &mut req)
            .await?;
        let eff_batch_size = apply_batch_size_override(
            workflow_json,
            &mut req.overrides,
            req.batch_size,
            object_info,
        );
        let compiled = compile_workflow(
            workflow_json,
            &CompileOptions {
                positive: req.positive.clone(),
                negative: req.negative.clone(),
                overrides: req.overrides.clone(),
                random_seed: req.random_seed,
                random_seed_value: item.seed.or(req.seed),
                normalize: true,
            },
            object_info,
        )?;
        let mut params_snapshot = build_run_params_snapshot(&RunParamsSnapshotInput {
            workflow_name: &item.workflow_name,
            workflow: workflow_json,
            overrides: &req.overrides,
            compiled: &compiled.prompt,
            seed_used: compiled.seed_used,
            random_seed: req.random_seed,
            batch_size: eff_batch_size,
            prompt_id: &item.id,
            collection_id: req.collection_id.as_deref().filter(|s| !s.is_empty()),
            collection_title: req.collection_title.as_deref().filter(|s| !s.is_empty()),
            scene_id: req.scene_id.as_deref().filter(|s| !s.is_empty()),
            scene_title: req.scene_title.as_deref().filter(|s| !s.is_empty()),
            input_assets: &req.input_assets,
            object_info,
        })?;
        params_snapshot.preview_method = Some(preview_method.to_owned());
        let params_json = serde_json::to_string(&params_snapshot)?;

        // Arm-before-submit in SQLite BEFORE calling POST /prompt
        arm_item_and_stage_run(
            self.store(),
            &item.id,
            batch_id,
            &NewRunInput {
                submission_id: item.id.clone(),
                target: target.clone(),
                workflow_id: item.workflow_name.clone(),
                state: "submitting".to_owned(),
                title: item.title.clone(),
                positive: req.positive,
                negative: req.negative,
                params_json,
            },
        )?;

        let mut ws_guard = self.ws().watch_run(&target.url, &item.id).await?;
        let submitted = self
            .comfy_client()
            .submit_prompt(
                &target.url,
                &compiled.prompt,
                Some(&item.id),
                preview_method,
            )
            .await?;
        ws_guard.bind_comfy_prompt_id(&submitted.prompt_id);
        let _ = patch_run_params_fields(
            self.store(),
            &item.id,
            Some(&submitted.prompt_id),
            None,
            None,
        );

        let running_at = update_run_and_item_state(
            self.store(),
            &item.id,
            Some(batch_id),
            Some(&item.id),
            ("running", "running"),
            "",
            false,
        )?;
        self.emit_run_updated(&item.id, "running", running_at);
        Ok((submitted.prompt_id, ws_guard))
    }

    async fn wait_for_ws_completion(
        &self,
        base_url: &str,
        prompt_id: &str,
        ws_guard: &mut RunWatchGuard,
        cancel_token: &CancellationToken,
    ) -> Result<Vec<ComfyOutputRef>, GenerationError> {
        const HISTORY_POLL_INTERVAL: Duration = Duration::from_secs(1);
        const HISTORY_POLL_TIMEOUT: Duration = Duration::from_secs(5);

        let mut collected = Vec::new();
        let deadline = tokio::time::sleep(self.run_wait_timeout());
        tokio::pin!(deadline);

        let mut history_poll = tokio::time::interval_at(
            tokio::time::Instant::now() + HISTORY_POLL_INTERVAL,
            HISTORY_POLL_INTERVAL,
        );
        history_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                biased;
                () = cancel_token.cancelled() => return Err(GenerationError::Cancelled),
                () = &mut deadline => {
                    if let Ok(Some(entry)) = self.comfy_client().history(base_url, prompt_id).await {
                        if let Some(res) = resolve_history_completion(&entry, prompt_id) {
                            let outputs = res?;
                            merge_unique_outputs(&mut collected, outputs);
                            return Ok(collected);
                        }
                        merge_unique_outputs(&mut collected, extract_history_outputs(&entry));
                        return Ok(collected);
                    }
                    return Err(GenerationError::ComfyExecution(format!(
                        "timed out waiting for ComfyUI run '{prompt_id}'"
                    )));
                }
                maybe_ev = ws_guard.recv() => {
                    let Some(ev) = maybe_ev else {
                        return Err(GenerationError::ComfyOffline(
                            "ComfyUI WebSocket channel closed".to_owned(),
                        ));
                    };
                    match ev {
                        ComfyWsEvent::Executed { outputs, .. } => {
                            merge_unique_outputs(&mut collected, outputs);
                        }
                        ComfyWsEvent::ExecutionSuccess { .. }
                        | ComfyWsEvent::ExecutingFinished { .. } => {
                            return Ok(collected);
                        }
                        ComfyWsEvent::ExecutionError { message, .. } => {
                            return Err(GenerationError::ComfyExecution(message));
                        }
                        ComfyWsEvent::ExecutionInterrupted { .. } => {
                            return Err(GenerationError::Cancelled);
                        }
                        ComfyWsEvent::Progress { .. } | ComfyWsEvent::Preview { .. } => {}
                    }
                }
                _ = history_poll.tick() => {
                    let poll_res = tokio::select! {
                        () = cancel_token.cancelled() => return Err(GenerationError::Cancelled),
                        res = tokio::time::timeout(
                            HISTORY_POLL_TIMEOUT,
                            self.comfy_client().history(base_url, prompt_id),
                        ) => res,
                    };
                    if let Ok(Ok(Some(entry))) = poll_res
                        && let Some(res) = resolve_history_completion(&entry, prompt_id)
                    {
                        let outputs = res?;
                        merge_unique_outputs(&mut collected, outputs);
                        return Ok(collected);
                    }
                }
            }
        }
    }

    pub(crate) async fn archive_outputs(
        &self,
        base_url: &str,
        submission_id: &str,
        workflow: Option<&Value>,
        outputs: &[ComfyOutputRef],
    ) -> Result<Vec<StoredRunOutputRow>, GenerationError> {
        let downloads = join_all(outputs.iter().enumerate().map(|(idx, out)| {
            let comfy = self.comfy_client().clone();
            let url = base_url.to_owned();
            let item = out.clone();
            async move {
                let bytes_res = comfy
                    .download_view(&url, &item.filename, &item.subfolder, &item.image_type)
                    .await;
                (idx, item, bytes_res)
            }
        }))
        .await;

        let mut stored = Vec::with_capacity(downloads.len());
        for (idx, item, bytes_res) in downloads {
            let (raw_bytes, _) = bytes_res?;
            let summary = self.assets().import_bytes(&raw_bytes)?;
            let stage = output_stage(workflow, &item.node_execution_id, &item.image_type);
            stored.push(StoredRunOutputRow {
                position: u32::try_from(idx).unwrap_or(u32::MAX),
                node_execution_id: item.node_execution_id,
                image_type: item.image_type,
                filename: item.filename,
                subfolder: item.subfolder,
                stage,
                asset_sha256: Some(summary.sha256),
                width: Some(summary.width),
                height: Some(summary.height),
                size_bytes: Some(summary.size_bytes),
            });
        }
        replace_run_outputs(self.store(), submission_id, base_url, &stored)?;
        Ok(stored)
    }

    /// Reconciles non-terminal / armed runs on server boot against ComfyUI `/history` & `/queue`.
    pub async fn reconcile_on_startup(&self) -> Result<Vec<String>, GenerationError> {
        let pending = list_unreconciled_runs(self.store())?;
        let mut reconciled = Vec::new();
        for (submission_id, instance_url, batch_id) in pending {
            if let Ok(Some(history_entry)) = self
                .comfy_client()
                .history(&instance_url, &submission_id)
                .await
            {
                let wf_json = load_batch_workflow_for_item(self.store(), &submission_id)
                    .ok()
                    .flatten();
                let outputs = extract_history_outputs(&history_entry);
                let archived = self
                    .archive_outputs(&instance_url, &submission_id, wf_json.as_ref(), &outputs)
                    .await?;
                let updated_at = update_run_and_item_state(
                    self.store(),
                    &submission_id,
                    batch_id.as_deref(),
                    batch_id.as_ref().map(|_| submission_id.as_str()),
                    ("succeeded", "completed"),
                    "",
                    !archived.is_empty(),
                )?;
                self.emit_run_updated(&submission_id, "succeeded", updated_at);
                reconciled.push(submission_id);
                continue;
            }
            if let Ok(queue) = self.comfy_client().queue(&instance_url).await
                && queue.contains(&submission_id)
            {
                continue;
            }
            let updated_at = update_run_and_item_state(
                self.store(),
                &submission_id,
                batch_id.as_deref(),
                batch_id.as_ref().map(|_| submission_id.as_str()),
                ("failed", "failed"),
                "Interrupted before ComfyUI completion",
                false,
            )?;
            self.emit_run_updated(&submission_id, "failed", updated_at);
            reconciled.push(submission_id);
        }
        let _ = reconcile_stale_batch_items(self.store())?;
        Ok(reconciled)
    }
}
