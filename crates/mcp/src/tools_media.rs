use std::collections::BTreeMap;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::Value;
use workbench_contracts::{
    ApiError, BatchJobResponse, ErrorCode, InstanceKind, ResourceKind, SubmitGenerationRequest,
    VisionAnalyzeRequest,
};
use workbench_generation::ComfyTarget;

use crate::auth_ctx::{audit_and_map_err, load_workflow_json, ok_structured};
use crate::envelopes::RunsEnvelope;
use crate::error::{api_error_from_asset, api_error_from_generation, api_error_from_vision};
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

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssetShaParams {
    pub sha256: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct VisionAnalyzeParams {
    pub sha256: String,
    #[serde(default)]
    pub tag: Option<bool>,
    #[serde(default)]
    pub palette: Option<bool>,
    #[serde(default)]
    pub use_subject_mask: Option<bool>,
    #[serde(default)]
    pub character_colors: Option<bool>,
    #[serde(default)]
    pub watermarks: Option<bool>,
    #[serde(default)]
    pub prefer_cloud: Option<bool>,
    #[serde(default)]
    pub raw_threshold: Option<f64>,
    #[serde(default)]
    pub color_count: Option<u32>,
    #[serde(default)]
    pub watermark_threshold: Option<f64>,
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
                let api_err = api_error_from_generation(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "runs_list",
                    Some(ResourceKind::Run),
                    None,
                    &api_err,
                ));
            }
        };
        let payload = RunsEnvelope { runs };
        ok_structured(
            &self.services,
            &principal,
            "runs_list",
            Some(ResourceKind::Run),
            None,
            false,
            &payload,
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
                let api_err = api_error_from_generation(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "run_get",
                    Some(ResourceKind::Run),
                    Some(&params.submission_id),
                    &api_err,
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
            match load_workflow_json(&self.services, &params.workflow_name) {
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

        let (target, is_local) = match self.services.compute.active_instance(&principal).await {
            Ok(Some(inst)) => {
                let kind_str = match inst.kind {
                    InstanceKind::Local => "local",
                    InstanceKind::Colab => "colab",
                    InstanceKind::External => "external",
                };
                (
                    ComfyTarget {
                        kind: kind_str.to_owned(),
                        name: inst.name,
                        url: inst.url,
                    },
                    inst.kind == InstanceKind::Local,
                )
            }
            _ => (
                ComfyTarget {
                    kind: "local".to_owned(),
                    name: "local".to_owned(),
                    url: format!(
                        "http://127.0.0.1:{}",
                        self.services.manifest.local_defaults.port
                    ),
                },
                true,
            ),
        };

        if !principal.is_owner() && !is_local {
            let api_err = ApiError::new(
                ErrorCode::Forbidden,
                "Agents may only submit generation jobs to a local ComfyUI instance",
            );
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "generation_submit",
                Some(res_kind),
                res_id.as_deref(),
                &api_err,
            ));
        }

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
                    let api_err = api_error_from_generation(&err);
                    return Err(audit_and_map_err(
                        &self.services,
                        &principal,
                        "generation_submit",
                        Some(res_kind),
                        res_id.as_deref(),
                        &api_err,
                    ));
                }
            };
        if job.status == workbench_contracts::JobStatus::Queued {
            let generation = self.services.generation.clone();
            let job_id = job.id.clone();
            let batch_id = batch.id.clone();
            tokio::spawn(async move {
                let _ = generation.execute_batch_job(&job_id, &batch_id).await;
            });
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

    #[tool(
        name = "asset_get",
        description = "Read asset metadata, tags, palettes, and signed media URLs (enforces Asset grant and MediaPolicy redaction)"
    )]
    pub async fn asset_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<AssetShaParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let detail = match self.services.assets.get_detail(&principal, &params.sha256) {
            Ok(asset) => asset,
            Err(err) => {
                let api_err = api_error_from_asset(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_get",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "asset_get",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            detail.redacted,
            &detail,
        )
    }

    #[tool(
        name = "asset_effective_tags",
        description = "Read effective merged model + user tags for an asset with dictionary enrichment and MediaPolicy NSFW redaction"
    )]
    pub async fn asset_effective_tags(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<AssetShaParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let effective = match self
            .services
            .vision
            .effective_tags(&principal, &params.sha256)
        {
            Ok(tags) => tags,
            Err(err) => {
                let api_err = api_error_from_vision(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "asset_effective_tags",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "asset_effective_tags",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            effective.redacted,
            &effective,
        )
    }

    #[tool(
        name = "vision_analyze",
        description = "Analyze a granted asset via local vision workers (tagging, Oklab palette, character colors, watermark detection)"
    )]
    pub async fn vision_analyze(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<VisionAnalyzeParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let req = VisionAnalyzeRequest {
            tag: params.tag.unwrap_or(true),
            palette: params.palette.unwrap_or(true),
            use_subject_mask: params.use_subject_mask.unwrap_or(true),
            character_colors: params.character_colors.unwrap_or(false),
            watermarks: params.watermarks.unwrap_or(false),
            prefer_cloud: params.prefer_cloud.unwrap_or(false),
            raw_threshold: params.raw_threshold,
            color_count: params.color_count,
            watermark_threshold: params.watermark_threshold,
        };
        let result = match self
            .services
            .vision
            .analyze_asset(&principal, &params.sha256, &req, ctx.ct)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                let api_err = api_error_from_vision(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "vision_analyze",
                    Some(ResourceKind::Asset),
                    Some(&params.sha256),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "vision_analyze",
            Some(ResourceKind::Asset),
            Some(&params.sha256),
            result.redacted,
            &result,
        )
    }
}
