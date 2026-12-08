use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use workbench_compute::ColabCallOptions;
use workbench_contracts::{
    AccessLevel, ColabExecParams, JobId, JobKind, JobSnapshot, Principal, ResourceKind, ResourceRef,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColabStageKind {
    Push,
    Setup,
    Deploy,
    Attach,
}

#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColabReadinessReport {
    pub project_name: String,
    pub active_item_count: usize,
    pub session_available: bool,
    pub session_name: Option<String>,
    pub drive_mounted: bool,
    pub venv_ready: bool,
    pub sd_scripts_ready: bool,
    pub detail: String,
}

impl ColabTrainingRunner {
    pub fn enqueue_stage_job(
        &self,
        principal: &Principal,
        project_name: &str,
        kind: JobKind,
        label: impl Into<String>,
        payload: Value,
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
        let active_item_count = items.iter().filter(|i| !i.audit.excluded).count();

        let listed = self.colab.list_sessions(cancel.clone()).await;
        let session_name = match listed {
            Ok(res) => preferred_session
                .and_then(|pref| {
                    res.sessions
                        .iter()
                        .find(|s| s.name == pref)
                        .map(|s| s.name.clone())
                })
                .or_else(|| res.sessions.first().map(|s| s.name.clone())),
            Err(err) => {
                return Ok(ColabReadinessReport {
                    project_name: clean_proj.to_owned(),
                    active_item_count,
                    session_available: false,
                    session_name: None,
                    drive_mounted: false,
                    venv_ready: false,
                    sd_scripts_ready: false,
                    detail: format!("Colab session probe unavailable: {err}"),
                });
            }
        };

        let Some(session) = session_name else {
            return Ok(ColabReadinessReport {
                project_name: clean_proj.to_owned(),
                active_item_count,
                session_available: false,
                session_name: None,
                drive_mounted: false,
                venv_ready: false,
                sd_scripts_ready: false,
                detail: "No active Colab runtime session found".to_owned(),
            });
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
            Ok(parsed) => Ok(ColabReadinessReport {
                project_name: clean_proj.to_owned(),
                active_item_count,
                session_available: true,
                session_name: Some(session),
                drive_mounted: parsed
                    .get("driveMounted")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                venv_ready: parsed
                    .get("venvReady")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                sd_scripts_ready: parsed
                    .get("sdScriptsReady")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                detail: "Colab runtime reachable".to_owned(),
            }),
            Err(err) => Ok(ColabReadinessReport {
                project_name: clean_proj.to_owned(),
                active_item_count,
                session_available: true,
                session_name: Some(session),
                drive_mounted: false,
                venv_ready: false,
                sd_scripts_ready: false,
                detail: format!("Remote probe failed: {err}"),
            }),
        }
    }

    pub async fn execute_stage_job(
        &self,
        job_id: &JobId,
        stage: ColabStageKind,
        req: &ColabTrainRequest,
    ) -> Result<Value, TrainingError> {
        let (_, cancel) = self.jobs.mark_running(job_id)?;
        let res = self.run_stage_inner(job_id, stage, req, &cancel).await;
        match res {
            Ok(val) => {
                let _ = self.jobs.complete(job_id, Some(&val));
                Ok(val)
            }
            Err(TrainingError::Cancelled) => {
                let _ = self
                    .jobs
                    .mark_cancelled(job_id, Some("Cancelled by user".to_owned()));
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
    ) -> Result<Value, TrainingError> {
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
                Ok(json!({ "stage": "push", "session": session, "preparedCount": prepared_count }))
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
                Ok(json!({ "stage": "setup", "session": session, "ready": true }))
            }
            ColabStageKind::Deploy => {
                self.ensure_drive_mounted(&ctx).await?;
                let res = self
                    .colab
                    .exec_script(
                        ColabExecParams {
                            session: session.clone(),
                            script: build_deploy_lora_script(
                                clean_proj, drive_root, lora_root, None,
                            ),
                            timeout_s: Some(120.0),
                            env: None,
                            max_retries: Some(1),
                            stream: Some(false),
                        },
                        opts,
                    )
                    .await?;
                let parsed = parse_marker_json(
                    &res.output,
                    "LORA_DEPLOY_BEGIN",
                    "LORA_DEPLOY_END",
                    "deploy",
                )?;
                Ok(json!({ "stage": "deploy", "session": session, "deploy": parsed }))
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
                Ok(json!({ "stage": "attach", "session": session, "completed": true }))
            }
        }
    }
}
