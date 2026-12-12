use std::collections::BTreeMap;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use workbench_contracts::{BatchJobResponse, JobStatus, ResourceKind, SubmitGenerationRequest};

use crate::auth_ctx::{audit_and_map_err, ok_structured};
use crate::envelopes::RunsEnvelope;
use crate::server::WorkbenchMcpServer;

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunsListParams {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunGetParams {
    pub submission_id: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct GenerationSubmitParams {
    pub workflow_name: String,
    pub positive: String,
    #[serde(default)]
    pub negative: String,
    #[serde(default)]
    pub collection_id: Option<String>,
    #[serde(default)]
    pub scene_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub overrides: BTreeMap<String, Value>,
    #[serde(default)]
    pub input_assets: BTreeMap<String, String>,
    #[serde(default)]
    pub random_seed: Option<bool>,
    #[serde(default)]
    pub seed: Option<u64>,
    #[serde(default)]
    pub batch_size: Option<u32>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[tool_router(router = media_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "runs_list",
        description = "List recent generation runs visible to the caller (scoped to granted runs for Agents)"
    )]
    pub async fn runs_list(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<RunsListParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let runs = match self
            .services
            .generation
            .list_runs(&principal, params.limit.unwrap_or(50).clamp(1, 200))
        {
            Ok(list) => list,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "runs_list",
                    Some(ResourceKind::Run),
                    None,
                    &err.to_api_error(),
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "runs_list",
            Some(ResourceKind::Run),
            None,
            false,
            &RunsEnvelope { runs },
        )
    }

    #[tool(
        name = "run_get",
        description = "Read a generation run's metadata and outputs (enforces Run grant and MediaPolicy NSFW redaction)"
    )]
    pub async fn run_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<RunGetParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let detail = match self
            .services
            .generation
            .get_run(&principal, &params.submission_id)
        {
            Ok(run) => run,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "run_get",
                    Some(ResourceKind::Run),
                    Some(&params.submission_id),
                    &err.to_api_error(),
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "run_get",
            Some(ResourceKind::Run),
            Some(&params.submission_id),
            detail.redacted,
            &detail,
        )
    }

    #[tool(
        name = "generation_submit",
        description = "Submit a single scene generation job against the active ComfyUI instance (local-only and approval-gated for Agents)"
    )]
    pub async fn generation_submit(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<GenerationSubmitParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let res_kind = params
            .collection_id
            .as_ref()
            .map_or(ResourceKind::Run, |_| ResourceKind::Collection);
        let res_id = params.collection_id.clone();

        let (canonical_wf, workflow_json) =
            match self.services.load_workflow_json(&params.workflow_name) {
                Ok(pair) => pair,
                Err(err) => {
                    return Err(audit_and_map_err(
                        &self.services,
                        &principal,
                        "generation_submit",
                        Some(res_kind),
                        res_id.as_deref(),
                        &err,
                    ));
                }
            };

        let target = match self
            .services
            .resolve_agent_scoped_target(&principal, None)
            .await
        {
            Ok(target) => target,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "generation_submit",
                    Some(res_kind),
                    res_id.as_deref(),
                    &err,
                ));
            }
        };

        let req = SubmitGenerationRequest {
            workflow_name: canonical_wf,
            positive: params.positive,
            negative: params.negative,
            collection_id: params.collection_id,
            scene_id: params.scene_id,
            title: params.title,
            overrides: params.overrides,
            input_assets: params.input_assets,
            random_seed: params.random_seed.unwrap_or(true),
            seed: params.seed,
            batch_size: params.batch_size,
            request_id: params.request_id,
            instance_url: Some(target.url.clone()),
        };

        let (batch, job) =
            match self
                .services
                .generation
                .submit_single(&principal, target, workflow_json, req)
            {
                Ok(pair) => pair,
                Err(err) => {
                    return Err(audit_and_map_err(
                        &self.services,
                        &principal,
                        "generation_submit",
                        Some(res_kind),
                        res_id.as_deref(),
                        &err.to_api_error(),
                    ));
                }
            };
        if job.status == JobStatus::Queued {
            self.services
                .spawn_studio_batch(job.id.clone(), batch.id.clone());
        }
        let batch_id = batch.id.clone();
        let payload = BatchJobResponse { batch, job };
        ok_structured(
            &self.services,
            &principal,
            "generation_submit",
            Some(ResourceKind::Run),
            Some(&batch_id),
            false,
            &payload,
        )
    }
}
