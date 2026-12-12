use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use serde::Serialize;
use workbench_auth::CreateProposalRequest;
use workbench_contracts::{
    AgentProposalPatch, ApiError, BatchCreateProposalsResponse, ErrorCode, NullablePatch,
    Principal, ResourceKind,
};
use workbench_training::PatchItemRequest;

use crate::auth_ctx::{audit_and_map_err, ok_structured};
use crate::envelopes::LoraProjectsEnvelope;
use crate::server::WorkbenchMcpServer;
use crate::tools_lora_params::{
    LoraConfigUpdateParams, LoraItemExcludeParams, LoraPrepareParams, LoraProjectParams,
    LoraProposeCaptionParams, LoraProposeCaptionsBatchParams,
};

fn resolve_unique_sha(candidates: &[&str], raw_prefix: &str) -> Result<String, ApiError> {
    let needle = raw_prefix.trim().to_ascii_lowercase();
    if needle.is_empty() {
        return Err(ApiError::new(
            ErrorCode::ValidationError,
            "sha256 or prefix must not be empty",
        ));
    }
    let matches: Vec<&str> = candidates
        .iter()
        .copied()
        .filter(|sha| sha.to_ascii_lowercase().starts_with(&needle))
        .collect();
    match matches.as_slice() {
        [exact] => Ok((*exact).to_owned()),
        [] => Err(ApiError::new(
            ErrorCode::NotFound,
            format!("no project item matches sha/prefix '{raw_prefix}'"),
        )),
        _ => Err(ApiError::new(
            ErrorCode::ValidationError,
            format!(
                "ambiguous sha prefix '{raw_prefix}' matched {} items",
                matches.len()
            ),
        )),
    }
}

impl WorkbenchMcpServer {
    pub(crate) fn audit_lora<T: Serialize>(
        &self,
        principal: &Principal,
        action: &str,
        project_name: Option<&str>,
        redacted: bool,
        payload: &T,
    ) -> Result<CallToolResult, ErrorData> {
        ok_structured(
            &self.services,
            principal,
            action,
            Some(ResourceKind::LoraProject),
            project_name,
            redacted,
            payload,
        )
    }

    pub(crate) fn err_lora(
        &self,
        principal: &Principal,
        action: &str,
        project_name: Option<&str>,
        err: &ApiError,
    ) -> ErrorData {
        audit_and_map_err(
            &self.services,
            principal,
            action,
            Some(ResourceKind::LoraProject),
            project_name,
            err,
        )
    }
}

#[tool_router(router = lora_router, vis = "pub(crate)")]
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
        let projects = self
            .services
            .training
            .list_projects(&principal)
            .map_err(|e| {
                self.err_lora(&principal, "lora_projects_list", None, &e.to_api_error())
            })?;
        self.audit_lora(
            &principal,
            "lora_projects_list",
            None,
            false,
            &LoraProjectsEnvelope { projects },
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
        let detail = self
            .services
            .training
            .get_project_detail(
                &principal,
                &params.project_name,
                params.redact_images.unwrap_or(false),
            )
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_project_get",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        let any_redacted = detail.items.iter().any(|item| item.redacted);
        self.audit_lora(
            &principal,
            "lora_project_get",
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
        let report = self
            .services
            .training
            .audit_project(&principal, &params.project_name)
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_dataset_audit",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        self.audit_lora(
            &principal,
            "lora_dataset_audit",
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
        let proposal = self
            .services
            .training
            .propose_caption_edit(
                &principal,
                &params.project_name,
                &params.sha256,
                &params.caption,
                &summary_text,
            )
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_propose_caption",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        self.audit_lora(
            &principal,
            "lora_propose_caption",
            Some(&params.project_name),
            false,
            &proposal,
        )
    }

    #[tool(
        name = "lora_propose_captions_batch",
        description = "Stage multiple SetCaptionOverride AgentProposals in one atomic batch (supports 12-char sha256 prefixes and trigger validation)"
    )]
    pub async fn lora_propose_captions_batch(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraProposeCaptionsBatchParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let detail = self
            .services
            .training
            .get_project_detail(&principal, &params.project_name, false)
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_propose_captions_batch",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        let shas: Vec<&str> = detail.items.iter().map(|i| i.sha256.as_str()).collect();
        let trigger = detail.summary.trigger_word.trim().to_ascii_lowercase();
        let allow_missing = params.allow_missing_trigger.unwrap_or(false);

        let mut requests = Vec::with_capacity(params.items.len());
        for entry in params.items {
            let full_sha = resolve_unique_sha(&shas, &entry.sha256).map_err(|err| {
                self.err_lora(
                    &principal,
                    "lora_propose_captions_batch",
                    Some(&params.project_name),
                    &err,
                )
            })?;
            let caption = entry.caption.trim().to_owned();
            if caption.is_empty() {
                let err = ApiError::new(
                    ErrorCode::ValidationError,
                    format!("empty caption for '{}'", entry.sha256),
                );
                return Err(self.err_lora(
                    &principal,
                    "lora_propose_captions_batch",
                    Some(&params.project_name),
                    &err,
                ));
            }
            let is_no_humans = caption
                .split(',')
                .any(|tag| tag.trim().eq_ignore_ascii_case("no humans"));
            if !allow_missing && !trigger.is_empty() && !is_no_humans {
                let first = caption
                    .split(',')
                    .next()
                    .map_or("", str::trim)
                    .to_ascii_lowercase();
                if first != trigger {
                    let err = ApiError::new(
                        ErrorCode::ValidationError,
                        format!(
                            "caption for '{}' must start with trigger '{trigger}' (or set allowMissingTrigger=true)",
                            entry.sha256
                        ),
                    );
                    return Err(self.err_lora(
                        &principal,
                        "lora_propose_captions_batch",
                        Some(&params.project_name),
                        &err,
                    ));
                }
            }
            let summary = entry
                .summary
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or_else(
                    || format!("Caption review for {}", &full_sha[..12.min(full_sha.len())]),
                    ToOwned::to_owned,
                );
            requests.push(CreateProposalRequest {
                resource_kind: ResourceKind::LoraProject,
                resource_id: detail.summary.name.clone(),
                summary,
                patch: AgentProposalPatch::SetCaptionOverride {
                    project_name: detail.summary.name.clone(),
                    sha256: full_sha,
                    caption_override: caption,
                },
            });
        }

        let proposals = self
            .services
            .auth
            .create_proposals_batch(&principal, requests)
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_propose_captions_batch",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        self.audit_lora(
            &principal,
            "lora_propose_captions_batch",
            Some(&params.project_name),
            false,
            &BatchCreateProposalsResponse { proposals },
        )
    }

    #[tool(
        name = "lora_prepare_dataset",
        description = "Export clean staged dataset images/captions and project.toml for a granted LoRA project"
    )]
    pub async fn lora_prepare_dataset(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraPrepareParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let staging = self
            .services
            .data_dir
            .join("lora_staging")
            .join(params.project_name.trim());
        let summary = self
            .services
            .training
            .prepare_project(
                &principal,
                &params.project_name,
                &staging,
                params.allow_untagged.unwrap_or(false),
            )
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_prepare_dataset",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        let contract = summary.to_contract(principal.is_owner());
        self.audit_lora(
            &principal,
            "lora_prepare_dataset",
            Some(&params.project_name),
            false,
            &contract,
        )
    }

    #[tool(
        name = "lora_item_exclude",
        description = "Exclude or re-include a dataset item in a LoRA project (Owner only)"
    )]
    pub async fn lora_item_exclude(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraItemExcludeParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        self.services
            .training
            .patch_item(
                &principal,
                &params.project_name,
                &params.sha256,
                &PatchItemRequest {
                    group_folder: None,
                    caption_override: NullablePatch::Keep,
                    excluded: Some(params.excluded),
                    mask_rects: None,
                },
            )
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_item_exclude",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        let resp = workbench_contracts::UpsertLoraProjectItemResponse {
            updated: true,
            project: params.project_name.clone(),
            sha256: params.sha256,
        };
        self.audit_lora(
            &principal,
            "lora_item_exclude",
            Some(&params.project_name),
            false,
            &resp,
        )
    }

    #[tool(
        name = "lora_project_config_update",
        description = "Patch LoRA project hyperparameters and dataset thresholds (Owner only)"
    )]
    pub async fn lora_project_config_update(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<LoraConfigUpdateParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let detail = self
            .services
            .training
            .patch_project_config(&principal, &params.project_name, &params.patch)
            .map_err(|e| {
                self.err_lora(
                    &principal,
                    "lora_project_config_update",
                    Some(&params.project_name),
                    &e.to_api_error(),
                )
            })?;
        self.audit_lora(
            &principal,
            "lora_project_config_update",
            Some(&params.project_name),
            false,
            &detail,
        )
    }
}
