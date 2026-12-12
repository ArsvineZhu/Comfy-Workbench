use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, ColabTrainPayload, JobKind, JobPayload, JobSnapshot, JobStatus, Principal,
    ResourceKind, ResourceRef,
};
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::EnqueueJobRequest;
use workbench_training::ColabStageKind;

use crate::server::WorkbenchMcpServer;
use crate::tools_lora_params::{
    LoraPlanParams, LoraReadinessParams, LoraStageSessionParams, LoraStartTrainingParams,
    LoraWatermarkScanParams,
};

struct LoraStageSpec<'a> {
    principal: &'a Principal,
    action: &'a str,
    project_name: &'a str,
    session: Option<String>,
    checkpoint_name: Option<String>,
    stage: ColabStageKind,
    kind: JobKind,
    label_prefix: &'a str,
}

impl WorkbenchMcpServer {
    fn enqueue_lora_stage(&self, spec: LoraStageSpec<'_>) -> Result<CallToolResult, ErrorData> {
        let req = self.services.build_colab_train_request(
            spec.project_name.to_owned(),
            ColabTrainPayload {
                session: spec.session,
                checkpoint_name: spec.checkpoint_name,
                ..ColabTrainPayload::default()
            },
        );
        let snap: JobSnapshot = self
            .services
            .training_runner
            .enqueue_stage_job(
                spec.principal,
                spec.project_name,
                spec.kind,
                format!("{}: {}", spec.label_prefix, spec.project_name.trim()),
                JobPayload::ColabStage {
                    stage: spec.stage,
                    request: req.clone(),
                },
            )
            .map_err(|e| {
                self.err_lora(
                    spec.principal,
                    spec.action,
                    Some(spec.project_name),
                    &e.to_api_error(),
                )
            })?;
        if snap.status == JobStatus::Queued {
            self.services
                .spawn_colab_stage(snap.id.clone(), spec.stage, req);
        }
        self.audit_lora(
            spec.principal,
            spec.action,
            Some(spec.project_name),
            false,
            &snap,
        )
    }
}

#[tool_router(router = lora_train_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "lora_readiness",
        description = "Probe active Colab runtime readiness, GPU, Drive/venv/base model status, and running training state for a LoRA project"
    )]
    pub async fn lora_readiness(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraReadinessParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let drive_root = self.services.resolve_colab_drive_root(None);
        let lora_root = workbench_training::remote_scripts::default_lora_root(&drive_root);
        let (report_res, preflight) = tokio::join!(
            self.services.training_runner.check_readiness(
                &principal,
                &params.project_name,
                params.session.as_deref(),
                Some(drive_root.as_str()),
                Some(lora_root.as_str()),
                CancellationToken::new(),
            ),
            self.services.build_compute_preflight(&principal),
        );
        let mut report = report_res.map_err(|e| {
            self.err_lora(
                &principal,
                "lora_readiness",
                Some(&params.project_name),
                &e.to_api_error(),
            )
        })?;
        report.authenticated = preflight.google_auth.authenticated || report.authenticated;
        report.preflight = preflight;
        self.audit_lora(
            &principal,
            "lora_readiness",
            Some(&params.project_name),
            false,
            &report,
        )
    }

    #[tool(
        name = "lora_plan",
        description = "Compute the training hyperparameters, batch/epoch schedule, and VRAM plan for a granted LoRA project"
    )]
    pub async fn lora_plan(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraPlanParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let gpu_vram_mib = params
            .vram_gb
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|gb| (gb * 1024.0).round() as u32);
        let out_dir = self
            .services
            .data_dir
            .join("lora_staging")
            .join(params.project_name.trim())
            .join("plan_preview");
        let (plan, _) = self
            .services
            .training
            .build_training_plan_with_overrides(
                &principal,
                &params.project_name,
                params.preset,
                params.target_steps,
                gpu_vram_mib,
                &out_dir,
            )
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_plan",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        self.audit_lora(
            &principal,
            "lora_plan",
            Some(&params.project_name),
            false,
            &plan,
        )
    }

    #[tool(
        name = "lora_start_training",
        description = "Enqueue a detached Colab LoRA training job (automatically enters awaitingApproval for Agents)"
    )]
    pub async fn lora_start_training(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraStartTrainingParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let req = self.services.build_colab_train_request(
            params.project_name.clone(),
            ColabTrainPayload {
                session: params.session,
                gpu: params.gpu,
                preset: params.preset,
                resume: params.resume.unwrap_or(false),
                target_steps: params.target_steps,
                auto_deploy: params.auto_deploy.unwrap_or(true),
                drive_root: None,
                lora_root: None,
                allow_untagged: params.allow_untagged.unwrap_or(false),
                checkpoint_name: None,
            },
        );
        let job = self
            .services
            .training_runner
            .enqueue_train_job(&principal, &req)
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_start_training",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        if job.status == JobStatus::Queued {
            self.services.spawn_colab_train(job.id.clone(), req);
        }
        self.audit_lora(
            &principal,
            "lora_start_training",
            Some(&params.project_name),
            false,
            &job,
        )
    }

    #[tool(
        name = "lora_attach_train",
        description = "Attach to a running remote Colab training process and stream progress/logs (requires Run grant; awaitingApproval for Agents)"
    )]
    pub async fn lora_attach_train(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraStageSessionParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        self.enqueue_lora_stage(LoraStageSpec {
            principal: &principal,
            action: "lora_attach_train",
            project_name: &params.project_name,
            session: params.session,
            checkpoint_name: params.checkpoint_name,
            stage: ColabStageKind::Attach,
            kind: JobKind::ColabAttachTrain,
            label_prefix: "Colab LoRA attach",
        })
    }

    #[tool(
        name = "lora_deploy",
        description = "Deploy a trained LoRA checkpoint from Google Drive / Colab to ComfyUI (requires Run grant; awaitingApproval for Agents)"
    )]
    pub async fn lora_deploy(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraStageSessionParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        self.enqueue_lora_stage(LoraStageSpec {
            principal: &principal,
            action: "lora_deploy",
            project_name: &params.project_name,
            session: params.session,
            checkpoint_name: params.checkpoint_name,
            stage: ColabStageKind::Deploy,
            kind: JobKind::ColabSync,
            label_prefix: "Colab LoRA deploy",
        })
    }

    #[tool(
        name = "lora_watermark_scan",
        description = "Enqueue a watermark scan job across active assets in a LoRA project (awaitingApproval for Agents)"
    )]
    pub async fn lora_watermark_scan(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraWatermarkScanParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let clean_proj = validate_safe_slug(params.project_name.trim()).map_err(|e| {
            self.err_lora(
                &principal,
                "lora_watermark_scan",
                Some(&params.project_name),
                &e.to_api_error(),
            )
        })?;
        self.services
            .auth
            .check_access(
                &principal,
                ResourceKind::LoraProject,
                clean_proj,
                AccessLevel::Run,
            )
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_watermark_scan",
                    Some(clean_proj),
                    &e.to_api_error(),
                )
            })?;
        let shas = self
            .services
            .training
            .active_item_shas(&Principal::Owner, clean_proj)
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_watermark_scan",
                    Some(clean_proj),
                    &e.to_api_error(),
                )
            })?;
        let snap = self
            .services
            .jobs
            .enqueue(EnqueueJobRequest {
                kind: JobKind::LoraWatermarkScan,
                label: format!("LoRA watermark scan: {clean_proj}"),
                origin_principal_id: principal.id().to_owned(),
                resource_ref: Some(ResourceRef {
                    kind: ResourceKind::LoraProject,
                    id: clean_proj.to_owned(),
                }),
                payload: JobPayload::LoraWatermarkScan {
                    project_name: clean_proj.to_owned(),
                    shas: shas.clone(),
                    threshold: params.threshold,
                },
                requires_approval: !principal.is_owner(),
            })
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_watermark_scan",
                    Some(clean_proj),
                    &e.to_api_error(),
                )
            })?;
        if principal.is_owner() {
            self.services
                .spawn_watermark_scan(snap.id.clone(), shas, params.threshold);
        }
        self.audit_lora(
            &principal,
            "lora_watermark_scan",
            Some(clean_proj),
            false,
            &snap,
        )
    }
}
