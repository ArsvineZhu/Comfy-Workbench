use std::collections::BTreeMap;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use workbench_contracts::{ApiError, ErrorCode};
use workbench_dictionary::{
    SearchOptions, TagCategory, default_lint_rules, lint_prompt, load_lint_rules,
};
use workbench_workflows::{build_workflow_schema, sanitize_workflow, summarize_workflow};

use crate::auth_ctx::{
    audit_and_map_err, discover_workflow_files, load_workflow_json, ok_structured,
    require_meta_read,
};
use crate::envelopes::{HealthEnvelope, LintDiagnosticsEnvelope, WorkflowsEnvelope};
use crate::error::{api_error_from_model, api_error_from_workflow};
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

fn parse_category_filter(raw: &str) -> Option<TagCategory> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "general" | "0" => Some(TagCategory::General),
        "artist" | "1" => Some(TagCategory::Artist),
        "copyright" | "3" => Some(TagCategory::Copyright),
        "character" | "4" => Some(TagCategory::Character),
        "meta" | "5" => Some(TagCategory::Meta),
        _ => None,
    }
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

        let (dict_entries, dict_revision) = match self.services.dictionary.read() {
            Ok(guard) => (guard.len(), guard.revision().to_owned()),
            Err(_) => (0, String::new()),
        };
        let workflow_count = discover_workflow_files(&self.services).len();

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
            .and_then(parse_category_filter)
            .map(|c| vec![c]);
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
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "workflows_list",
                None,
                None,
                &err,
            ));
        }

        let files = discover_workflow_files(&self.services);
        let mut summaries = Vec::with_capacity(files.len());
        for (name, _) in files {
            if let Ok((canonical, wf)) = load_workflow_json(&self.services, &name)
                && let Ok(summary) = summarize_workflow(&canonical, &wf, None)
            {
                summaries.push(summary);
            }
        }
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
        if let Err(err) = require_meta_read(&principal) {
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "workflow_schema",
                None,
                Some(&params.name),
                &err,
            ));
        }

        let (canonical, raw_wf) = match load_workflow_json(&self.services, &params.name) {
            Ok(pair) => pair,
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
        let sanitized = sanitize_workflow(&raw_wf, !principal.is_owner());
        let schema =
            match build_workflow_schema(&canonical, &sanitized, &BTreeMap::new(), None, None) {
                Ok(s) => s,
                Err(err) => {
                    let api_err = api_error_from_workflow(&err);
                    return Err(audit_and_map_err(
                        &self.services,
                        &principal,
                        "workflow_schema",
                        None,
                        Some(&canonical),
                        &api_err,
                    ));
                }
            };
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
            .inventory(params.group.as_deref(), params.full_sha256.unwrap_or(false))
        {
            Ok(inv) => inv,
            Err(err) => {
                let api_err = api_error_from_model(&err);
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
