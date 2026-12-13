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
        let e_map = |e: workbench_auth::AuthError| {
            self.err_meta(&principal, "agent_whoami", &e.to_api_error())
        };
        let (token_name, grants, pending_count) = match &principal {
            Principal::Owner => (
                None,
                Vec::new(),
                self.services
                    .auth
                    .list_proposals(Some(AgentProposalStatus::Pending))
                    .map_err(e_map)?
                    .len(),
            ),
            Principal::Agent { token_id, .. } => (
                self.services.auth.get_token_name(token_id).map_err(e_map)?,
                self.services
                    .auth
                    .list_grants(Some(token_id))
                    .map_err(e_map)?,
                self.services
                    .auth
                    .list_proposals_for(&principal, Some(AgentProposalStatus::Pending))
                    .map_err(e_map)?
                    .len(),
            ),
        };
        self.ok_meta(&principal, "agent_whoami", &AuthWhoamiResponse {
            principal: principal.clone(),
            token_name,
            grants,
            pending_proposal_count: u32::try_from(pending_count).unwrap_or(u32::MAX),
            endpoints: vec![
                "MCP: agent_whoami, dictionary_*, workflows_list, workflow_schema, collections_*, scene_compile_prompt, proposal_*, runs_*, run_get, generation_submit, assets_list, asset_get, asset_image_read, asset_effective_tags, vision_*, lora_*, compute_*, jobs_list, job_get, job_logs, job_cancel".to_owned(),
                "CLI: workbench agent|collections|assets|vision|lora|compute|jobs|runs|workflows|dict|models".to_owned(),
            ],
        })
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
        require_meta_read(&principal)
            .map_err(|e| self.err_meta(&principal, "workbench_health", &e))?;
        let (dictionary_revision, dictionary_entries) = self.services.dictionary_stats();
        let workflow_count = self
            .services
            .workflow_catalog
            .discover_workflow_files()
            .len();
        self.ok_meta(
            &principal,
            "workbench_health",
            &HealthEnvelope {
                status: "ok",
                version: env!("CARGO_PKG_VERSION"),
                dictionary_entries,
                dictionary_revision,
                workflow_count,
            },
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
        require_meta_read(&principal)
            .map_err(|e| self.err_meta(&principal, "dictionary_search", &e))?;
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
        let dict = self.services.dictionary.read().map_err(|_| {
            self.err_meta(
                &principal,
                "dictionary_search",
                &ApiError::new(ErrorCode::InternalError, "Dictionary lock poisoned"),
            )
        })?;
        self.ok_meta(
            &principal,
            "dictionary_search",
            &dict.search_with_options(&params.q, &opts),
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
        require_meta_read(&principal)
            .map_err(|e| self.err_meta(&principal, "dictionary_lookup", &e))?;
        let dict = self.services.dictionary.read().map_err(|_| {
            self.err_meta(
                &principal,
                "dictionary_lookup",
                &ApiError::new(ErrorCode::InternalError, "Dictionary lock poisoned"),
            )
        })?;
        self.ok_meta(&principal, "dictionary_lookup", &dict.lookup(&params.tags))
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
        require_meta_read(&principal)
            .map_err(|e| self.err_meta(&principal, "dictionary_lint", &e))?;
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
        self.ok_meta(
            &principal,
            "dictionary_lint",
            &LintDiagnosticsEnvelope {
                count: diagnostics.len(),
                diagnostics,
            },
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
        let workflows = self
            .services
            .workflow_catalog
            .list_summaries(&principal)
            .map_err(|e| self.err_meta(&principal, "workflows_list", &e.to_api_error()))?;
        self.ok_meta(
            &principal,
            "workflows_list",
            &WorkflowsEnvelope { workflows },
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
        let schema = self
            .services
            .workflow_schema(&principal, &params.name, None, false)
            .await
            .map_err(|e| {
                self.err_res(&principal, "workflow_schema", None, Some(&params.name), &e)
            })?;
        let canonical = schema.summary.name.clone();
        self.ok_res(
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
        require_meta_read(&principal)
            .map_err(|e| self.err_meta(&principal, "models_inventory", &e))?;
        let inventory = self
            .services
            .models
            .inventory_async(params.group, params.full_sha256.unwrap_or(false))
            .await
            .map_err(|e| self.err_meta(&principal, "models_inventory", &e.to_api_error()))?;
        self.ok_meta(&principal, "models_inventory", &inventory)
    }
}
