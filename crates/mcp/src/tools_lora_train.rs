use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use tokio_util::sync::CancellationToken;
use workbench_contracts::{
    AccessLevel, ColabTrainPayload, JobKind, JobPayload, JobSnapshot, JobStatus, ResourceKind,
    ResourceRef,
};
use workbench_platform::files::validate_safe_slug;
use workbench_platform::jobs::EnqueueJobRequest;
use workbench_training::ColabStageKind;

use crate::server::WorkbenchMcpServer;
use crate::tools_lora_params::{
    LoraPlanParams, LoraReadinessParams, LoraStageSessionParams, LoraStartTrainingParams,
    LoraWatermarkScanParams,
};

impl WorkbenchMcpServer {
    fn enqueue_lora_stage(
        &self,
        ctx: &RequestContext<RoleServer>,
        action: &str,
        params: LoraStageSessionParams,
        stage: ColabStageKind,
        kind: JobKind,
        label_prefix: &str,
    ) -> Result<CallToolResult, ErrorData> {
        self.run_lora(ctx, action, Some(&params.project_name), |p| {
            let req = workbench_training::build_colab_train_request(
                params.project_name.clone(),
                ColabTrainPayload {
                    session: params.session,
                    checkpoint_name: params.checkpoint_name,
                    ..ColabTrainPayload::default()
                },
                &self.services.local_overrides,
                &self.services.manifest,
            );
            let snap: JobSnapshot = self
                .services
                .training_runner
                .enqueue_stage_job(
                    p,
                    &params.project_name,
                    kind,
                    format!("{label_prefix}: {}", params.project_name.trim()),
                    JobPayload::ColabStage {
                        stage,
                        request: req.clone(),
                    },
                )
                .map_err(|e| Box::new(e.to_api_error()))?;
            if snap.status == JobStatus::Queued {
                self.services.spawn_colab_stage(snap.id.clone(), stage, req);
            }
            Ok((snap, false))
        })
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
        let drive_root = workbench_training::resolve_colab_drive_root(
            None,
            &self.services.local_overrides,
            &self.services.manifest,
        );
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
            self.services
                .compute
                .build_preflight(&principal, &self.services.data_dir),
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
        self.run_lora(&ctx, "lora_plan", Some(&params.project_name), |p| {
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
                    p,
                    &params.project_name,
                    params.preset,
                    params.target_steps,
                    gpu_vram_mib,
                    &out_dir,
                )
                .map_err(|e| Box::new(e.to_api_error()))?;
            Ok((plan, false))
        })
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
        self.run_lora(
            &ctx,
            "lora_start_training",
            Some(&params.project_name),
            |p| {
                let req = workbench_training::build_colab_train_request(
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
                    &self.services.local_overrides,
                    &self.services.manifest,
                );
                let job = self
                    .services
                    .training_runner
                    .enqueue_train_job(p, &req)
                    .map_err(|e| Box::new(e.to_api_error()))?;
                if job.status == JobStatus::Queued {
                    self.services.spawn_colab_train(job.id.clone(), req);
                }
                Ok((job, false))
            },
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
        self.enqueue_lora_stage(
            &ctx,
            "lora_attach_train",
            params,
            ColabStageKind::Attach,
            JobKind::ColabAttachTrain,
            "Colab LoRA attach",
        )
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
        self.enqueue_lora_stage(
            &ctx,
            "lora_deploy",
            params,
            ColabStageKind::Deploy,
            JobKind::ColabSync,
            "Colab LoRA deploy",
        )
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
        self.run_lora(
            &ctx,
            "lora_watermark_scan",
            Some(&params.project_name),
            |p| {
                let clean_proj =
                    validate_safe_slug(params.project_name.trim()).map_err(|e| e.to_api_error())?;
                self.services
                    .auth
                    .check_access(p, ResourceKind::LoraProject, clean_proj, AccessLevel::Run)
                    .map_err(|e| Box::new(e.to_api_error()))?;
                let shas = self
                    .services
                    .training
                    .active_item_shas(&workbench_contracts::Principal::Owner, clean_proj)
                    .map_err(|e| Box::new(e.to_api_error()))?;
                let snap = self
                    .services
                    .jobs
                    .enqueue(EnqueueJobRequest {
                        kind: JobKind::LoraWatermarkScan,
                        label: format!("LoRA watermark scan: {clean_proj}"),
                        origin_principal_id: p.id().to_owned(),
                        resource_ref: Some(ResourceRef {
                            kind: ResourceKind::LoraProject,
                            id: clean_proj.to_owned(),
                        }),
                        payload: JobPayload::LoraWatermarkScan {
                            project_name: clean_proj.to_owned(),
                            shas: shas.clone(),
                            threshold: params.threshold,
                        },
                        requires_approval: !p.is_owner(),
                    })
                    .map_err(|e| Box::new(e.to_api_error()))?;
                if p.is_owner() {
                    self.services
                        .spawn_watermark_scan(snap.id.clone(), shas, params.threshold);
                }
                Ok((snap, false))
            },
        )
    }
}
