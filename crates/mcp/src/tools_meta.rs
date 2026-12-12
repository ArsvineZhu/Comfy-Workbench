use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use workbench_contracts::{
    AgentProposalStatus, ApiError, AuthWhoamiResponse, ErrorCode, Principal,
};
use workbench_core::require_meta_read;
use workbench_dictionary::{
    SearchOptions, TagCategory, default_lint_rules, lint_prompt, load_lint_rules,
};

use crate::auth_ctx::{audit_and_map_err, ok_structured};
use crate::envelopes::{HealthEnvelope, LintDiagnosticsEnvelope, WorkflowsEnvelope};
use crate::server::WorkbenchMcpServer;

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DictionarySearchParams {
    pub q: String,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub category: Option<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryLookupParams {
    pub tags: Vec<String>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryLintParams {
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub positive: Option<String>,
    #[serde(default)]
    pub negative: Option<String>,
    #[serde(default)]
    pub positive_tags: Option<Vec<String>>,
    #[serde(default)]
    pub negative_tags: Option<Vec<String>>,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSchemaParams {
    pub name: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelsInventoryParams {
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub full_sha256: Option<bool>,
}

fn split_prompt_tags(raw: &str) -> Vec<String> {
    raw.split([',', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

#[tool_router(router = meta_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "agent_whoami",
        description = "Inspect caller principal, token name, granted resources, pending proposal count, and available endpoints"
    )]
    pub async fn agent_whoami(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let (token_name, grants, pending_count) = match &principal {
            Principal::Owner => (
                None,
                Vec::new(),
                self.services
                    .auth
                    .list_proposals(Some(AgentProposalStatus::Pending))
                    .map_err(|e| {
                        audit_and_map_err(
                            &self.services,
                            &principal,
                            "agent_whoami",
                            None,
                            None,
                            &e.to_api_error(),
                        )
                    })?
                    .len(),
            ),
            Principal::Agent { token_id, .. } => (
                self.services.auth.get_token_name(token_id).map_err(|e| {
                    audit_and_map_err(
                        &self.services,
                        &principal,
                        "agent_whoami",
                        None,
                        None,
                        &e.to_api_error(),
                    )
                })?,
                self.services
                    .auth
                    .list_grants(Some(token_id))
                    .map_err(|e| {
                        audit_and_map_err(
                            &self.services,
                            &principal,
                            "agent_whoami",
                            None,
                            None,
                            &e.to_api_error(),
                        )
                    })?,
                self.services
                    .auth
                    .list_proposals_for(&principal, Some(AgentProposalStatus::Pending))
                    .map_err(|e| {
                        audit_and_map_err(
                            &self.services,
                            &principal,
                            "agent_whoami",
                            None,
                            None,
                            &e.to_api_error(),
                        )
                    })?
                    .len(),
            ),
        };
        let payload = AuthWhoamiResponse {
            principal: principal.clone(),
            token_name,
            grants,
            pending_proposal_count: u32::try_from(pending_count).unwrap_or(u32::MAX),
            endpoints: vec![
                "MCP: agent_whoami, dictionary_*, workflows_list, workflow_schema, collections_*, scene_compile_prompt, proposal_*, runs_*, run_get, generation_submit, assets_list, asset_get, asset_image_read, asset_effective_tags, vision_*, lora_*, compute_*, jobs_list, job_get, job_logs, job_cancel".to_owned(),
                "CLI: workbench agent|collections|assets|vision|lora|compute|jobs|runs|workflows|dict|models".to_owned(),
            ],
        };
        ok_structured(
            &self.services,
            &principal,
            "agent_whoami",
            None,
            None,
            false,
            &payload,
        )
    }

    #[tool(
        name = "workbench_health",
        description = "Return Comfy Workbench runtime health, dictionary stats, and workflow count (never includes host paths)"
    )]
    pub async fn workbench_health(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "workbench_health",
                None,
                None,
                &err,
            ));
        }

        let (dict_revision, dict_entries) = self.services.dictionary_stats();
        let workflow_count = self.services.discover_workflow_files().len();

        let payload = HealthEnvelope {
            status: "ok",
            version: env!("CARGO_PKG_VERSION"),
            dictionary_entries: dict_entries,
            dictionary_revision: dict_revision,
            workflow_count,
        };
        ok_structured(
            &self.services,
            &principal,
            "workbench_health",
            None,
            None,
            false,
            &payload,
        )
    }

    #[tool(
        name = "dictionary_search",
        description = "Search the bilingual Danbooru/e621 tag dictionary by English, Chinese, alias, or @artist prefix"
    )]
    pub async fn dictionary_search(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<DictionarySearchParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "dictionary_search",
                None,
                None,
                &err,
            ));
        }

        let categories = params
            .category
            .as_deref()
            .map(|raw| {
                raw.split(',')
                    .filter_map(TagCategory::parse_flexible)
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());
        let opts = SearchOptions {
            limit: params.limit.unwrap_or(20).clamp(1, 100),
            categories,
        };
        let result = if let Ok(dict) = self.services.dictionary.read() {
            dict.search_with_options(&params.q, &opts)
        } else {
            let err = ApiError::new(ErrorCode::InternalError, "Dictionary lock poisoned");
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "dictionary_search",
                None,
                None,
                &err,
            ));
        };
        ok_structured(
            &self.services,
            &principal,
            "dictionary_search",
            None,
            None,
            false,
            &result,
        )
    }

    #[tool(
        name = "dictionary_lookup",
        description = "Batch lookup tags for canonical name, Chinese translation, category, group, and canonical NSFW classification"
    )]
    pub async fn dictionary_lookup(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<DictionaryLookupParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "dictionary_lookup",
                None,
                None,
                &err,
            ));
        }

        let result = if let Ok(dict) = self.services.dictionary.read() {
            dict.lookup(&params.tags)
        } else {
            let err = ApiError::new(ErrorCode::InternalError, "Dictionary lock poisoned");
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "dictionary_lookup",
                None,
                None,
                &err,
            ));
        };
        ok_structured(
            &self.services,
            &principal,
            "dictionary_lookup",
            None,
            None,
            false,
            &result,
        )
    }

    #[tool(
        name = "dictionary_lint",
        description = "Lint positive and negative prompt tags against built-in and custom contradiction/duplicate/syntax rules"
    )]
    pub async fn dictionary_lint(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<DictionaryLintParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "dictionary_lint",
                None,
                None,
                &err,
            ));
        }

        let mut positive = params.positive_tags.unwrap_or_default();
        if let Some(raw) = params.positive.as_deref().or(params.prompt.as_deref()) {
            positive.extend(split_prompt_tags(raw));
        }
        let mut negative = params.negative_tags.unwrap_or_default();
        if let Some(raw) = params.negative.as_deref() {
            negative.extend(split_prompt_tags(raw));
        }

        let rules = load_lint_rules(&self.services.store).unwrap_or_else(|_| default_lint_rules());
        let diagnostics = match self.services.dictionary.read() {
            Ok(dict) => lint_prompt(&positive, &negative, &rules, Some(&dict)),
            Err(_) => lint_prompt(&positive, &negative, &rules, None),
        };
        let payload = LintDiagnosticsEnvelope {
            count: diagnostics.len(),
            diagnostics,
        };
        ok_structured(
            &self.services,
            &principal,
            "dictionary_lint",
            None,
            None,
            false,
            &payload,
        )
    }

    #[tool(
        name = "workflows_list",
        description = "Discover available ComfyUI workflows and their output stages (never includes host paths)"
    )]
    pub async fn workflows_list(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let summaries = match self.services.list_workflow_summaries(&principal) {
            Ok(list) => list,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "workflows_list",
                    None,
                    None,
                    &err,
                ));
            }
        };
        let payload = WorkflowsEnvelope {
            workflows: summaries,
        };
        ok_structured(
            &self.services,
            &principal,
            "workflows_list",
            None,
            None,
            false,
            &payload,
        )
    }

    #[tool(
        name = "workflow_schema",
        description = "Inspect a workflow's control fields, mode bindings, and output stages"
    )]
    pub async fn workflow_schema(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<WorkflowSchemaParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let schema = match self
            .services
            .workflow_schema(&principal, &params.name, None, false)
            .await
        {
            Ok(s) => s,
            Err(err) => {
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "workflow_schema",
                    None,
                    Some(&params.name),
                    &err,
                ));
            }
        };
        let canonical = schema.summary.name.clone();
        ok_structured(
            &self.services,
            &principal,
            "workflow_schema",
            None,
            Some(&canonical),
            false,
            &schema,
        )
    }

    #[tool(
        name = "models_inventory",
        description = "Return unified ComfyUI and vision model inventory and verification status (zero host paths)"
    )]
    pub async fn models_inventory(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ModelsInventoryParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "models_inventory",
                None,
                None,
                &err,
            ));
        }

        let inventory = match self
            .services
            .models
            .inventory_async(params.group, params.full_sha256.unwrap_or(false))
            .await
        {
            Ok(inv) => inv,
            Err(err) => {
                let api_err = err.to_api_error();
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "models_inventory",
                    None,
                    None,
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
            &principal,
            "models_inventory",
            None,
            None,
            false,
            &inventory,
        )
    }
}
