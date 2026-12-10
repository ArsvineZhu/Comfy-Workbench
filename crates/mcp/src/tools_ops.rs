use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use workbench_contracts::{ColabTrainPayload, JobId, JobStatus, LoraPreset, ResourceKind};

use crate::auth_ctx::{audit_and_map_err, ok_structured};
use crate::envelopes::{ComputeInstancesEnvelope, JobsEnvelope, LoraProjectsEnvelope};
use crate::server::WorkbenchMcpServer;

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProjectParams {
    pub project_name: String,
    #[serde(default)]
    pub redact_images: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraProposeCaptionParams {
    pub project_name: String,
    pub sha256: String,
    pub caption: String,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct LoraStartTrainingParams {
    pub project_name: String,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub gpu: Option<String>,
    #[serde(default)]
    pub preset: Option<LoraPreset>,
    #[serde(default)]
    pub resume: Option<bool>,
    #[serde(default)]
    pub target_steps: Option<u32>,
    #[serde(default)]
    pub auto_deploy: Option<bool>,
    #[serde(default)]
    pub allow_untagged: Option<bool>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobsListParams {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobGetParams {
    pub job_id: String,
}

#[tool_router(router = ops_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "lora_projects_list",
        description = "List LoRA training projects visible to the caller (scoped to granted projects for Agents)"
    )]
    pub async fn lora_projects_list(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let projects = match self.services.training.list_projects(&principal) {
            Ok(list) => list,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "lora_projects_list",
                    Some(ResourceKind::LoraProject),
                    None,
                    &api_err,
                ));
            }
        };
        let payload = LoraProjectsEnvelope { projects };
        ok_structured(
            &self.services,
            &principal,
            "lora_projects_list",
            Some(ResourceKind::LoraProject),
            None,
            false,
            &payload,
        )
    }

    #[tool(
        name = "lora_project_get",
        description = "Read a LoRA training project and its items (enforces LoraProject grant and MediaPolicy image redaction)"
    )]
    pub async fn lora_project_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraProjectParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let detail = match self.services.training.get_project_detail(
            &principal,
            &params.project_name,
            params.redact_images.unwrap_or(false),
        ) {
            Ok(proj) => proj,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "lora_project_get",
                    Some(ResourceKind::LoraProject),
                    Some(&params.project_name),
                    &api_err,
                ));
            }
        };
        let any_redacted = detail.items.iter().any(|item| item.redacted);
        ok_structured(
            &self.services,
            &principal,
            "lora_project_get",
            Some(ResourceKind::LoraProject),
            Some(&params.project_name),
            any_redacted,
            &detail,
        )
    }

    #[tool(
        name = "lora_dataset_audit",
        description = "Audit a granted LoRA project dataset for resolution, SDXL buckets, duplicates, lighting, and caption quality"
    )]
    pub async fn lora_dataset_audit(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraProjectParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let report = match self
            .services
            .training
            .audit_project(&principal, &params.project_name)
        {
            Ok(res) => res,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "lora_dataset_audit",
                    Some(ResourceKind::LoraProject),
                    Some(&params.project_name),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "lora_dataset_audit",
            Some(ResourceKind::LoraProject),
            Some(&params.project_name),
            false,
            &report,
        )
    }

    #[tool(
        name = "lora_propose_caption",
        description = "Stage an AgentProposal to edit a dataset item's caption without mutating the project directly"
    )]
    pub async fn lora_propose_caption(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraProposeCaptionParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let summary_text = params
            .summary
            .unwrap_or_else(|| format!("Update caption for asset {}", params.sha256));
        let proposal = match self.services.training.propose_caption_edit(
            &principal,
            &params.project_name,
            &params.sha256,
            &params.caption,
            &summary_text,
        ) {
            Ok(prop) => prop,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "lora_propose_caption",
                    Some(ResourceKind::LoraProject),
                    Some(&params.project_name),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "lora_propose_caption",
            Some(ResourceKind::LoraProject),
            Some(&params.project_name),
            false,
            &proposal,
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
        let job = match self
            .services
            .training_runner
            .enqueue_train_job(&principal, &req)
        {
            Ok(snap) => snap,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "lora_start_training",
                    Some(ResourceKind::LoraProject),
                    Some(&params.project_name),
                    &api_err,
                ));
            }
        };
        if job.status == JobStatus::Queued {
            self.services.spawn_colab_train(job.id.clone(), req);
        }
        ok_structured(
            &self.services,
            &principal,
            "lora_start_training",
            Some(ResourceKind::LoraProject),
            Some(&params.project_name),
            false,
            &job,
        )
    }

    #[tool(
        name = "compute_instances_list",
        description = "List discovered local, Colab, and external ComfyUI compute instances (zero host paths or secrets)"
    )]
    pub async fn compute_instances_list(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let instances = match self.services.compute.list_instances(&principal).await {
            Ok(list) => list,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "compute_instances_list",
                    None,
                    None,
                    &api_err,
                ));
            }
        };
        let payload = ComputeInstancesEnvelope { instances };
        ok_structured(
            &self.services,
            &principal,
            "compute_instances_list",
            None,
            None,
            false,
            &payload,
        )
    }

    #[tool(
        name = "compute_status",
        description = "Return active ComfyUI instance, tunnel status, and sanitized Colab auth state (zero host paths or secrets)"
    )]
    pub async fn compute_status(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let status = match self.services.compute.status(&principal).await {
            Ok(summary) => summary,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "compute_status",
                    None,
                    None,
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "compute_status",
            None,
            None,
            false,
            &status,
        )
    }

    #[tool(
        name = "jobs_list",
        description = "List recent durable background jobs (sensitive payloads redacted for ungranted Agents)"
    )]
    pub async fn jobs_list(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<JobsListParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let (jobs, any_redacted) = match self
            .services
            .list_jobs_for(&principal, params.limit.unwrap_or(50))
        {
            Ok(pair) => pair,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "jobs_list",
                    None,
                    None,
                    &err,
                ));
            }
        };
        let payload = JobsEnvelope { jobs };
        ok_structured(
            &self.services,
            &principal,
            "jobs_list",
            None,
            None,
            any_redacted,
            &payload,
        )
    }

    #[tool(
        name = "job_get",
        description = "Inspect status, progress, and result of a durable job by jobId"
    )]
    pub async fn job_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<JobGetParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let job_id = JobId(params.job_id.clone());
        let (clean, res_ref, redacted) = match self.services.get_job_for(&principal, &job_id) {
            Ok(triple) => triple,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "job_get",
                    None,
                    Some(&params.job_id),
                    &err,
                ));
            }
        };
        let rk = res_ref.as_ref().map(|r| r.kind);
        let rid = res_ref
            .as_ref()
            .map_or(params.job_id.as_str(), |r| r.id.as_str());
        ok_structured(
            &self.services,
            &principal,
            "job_get",
            rk,
            Some(rid),
            redacted,
            &clean,
        )
    }
}
