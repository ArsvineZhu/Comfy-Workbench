use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use workbench_auth::CreateProposalRequest;
use workbench_contracts::{
    AgentProposalPatch, AgentProposalStatus, ApiError, ErrorCode, ResourceKind,
};

use crate::envelopes::{CollectionsEnvelope, ProposalsEnvelope};
use crate::server::WorkbenchMcpServer;

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CollectionGetParams {
    pub collection_id: String,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SceneCompilePromptParams {
    pub collection_id: String,
    #[serde(default)]
    pub scene_id: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProposalCreateParams {
    pub resource_kind: ResourceKind,
    pub resource_id: String,
    pub summary: String,
    pub patch: AgentProposalPatch,
}

#[derive(Debug, Default, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProposalsListParams {
    #[serde(default)]
    pub status: Option<AgentProposalStatus>,
}

#[tool_router(router = studio_router, vis = "pub(crate)")]
impl WorkbenchMcpServer {
    #[tool(
        name = "collections_list",
        description = "List Prompt Studio collections visible to the caller (scoped to granted collections for Agents)"
    )]
    pub async fn collections_list(
        &self,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let collections = self
            .services
            .workflows
            .list_collections(&principal)
            .map_err(|e| {
                self.err_res(
                    &principal,
                    "collections_list",
                    Some(ResourceKind::Collection),
                    None,
                    &e.to_api_error(),
                )
            })?;
        self.ok_res(
            &principal,
            "collections_list",
            Some(ResourceKind::Collection),
            None,
            false,
            &CollectionsEnvelope { collections },
        )
    }

    #[tool(
        name = "collection_get",
        description = "Read a Prompt Studio collection by ID (requires Collection grant for Agents; private/redacted tags stripped)"
    )]
    pub async fn collection_get(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<CollectionGetParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let stored = self
            .services
            .workflows
            .get_collection(&principal, &params.collection_id)
            .map_err(|e| {
                self.err_res(
                    &principal,
                    "collection_get",
                    Some(ResourceKind::Collection),
                    Some(&params.collection_id),
                    &e.to_api_error(),
                )
            })?;
        self.ok_res(
            &principal,
            "collection_get",
            Some(ResourceKind::Collection),
            Some(&params.collection_id),
            !principal.is_owner(),
            &stored,
        )
    }

    #[tool(
        name = "scene_compile_prompt",
        description = "Compile the 3-layer positive and negative prompt for a granted collection and scene"
    )]
    pub async fn scene_compile_prompt(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<SceneCompilePromptParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let compiled = self
            .services
            .workflows
            .compile_scene_prompt(
                &principal,
                &params.collection_id,
                params.scene_id.as_deref(),
            )
            .map_err(|e| {
                self.err_res(
                    &principal,
                    "scene_compile_prompt",
                    Some(ResourceKind::Collection),
                    Some(&params.collection_id),
                    &e.to_api_error(),
                )
            })?;
        self.ok_res(
            &principal,
            "scene_compile_prompt",
            Some(ResourceKind::Collection),
            Some(&params.collection_id),
            false,
            &compiled,
        )
    }

    #[tool(
        name = "proposal_create",
        description = "Create a staged AgentProposal on a granted Collection or Scene without mutating user undo history directly"
    )]
    pub async fn proposal_create(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ProposalCreateParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        if params.summary.trim().is_empty() {
            return Err(self.err_res(
                &principal,
                "proposal_create",
                Some(params.resource_kind),
                Some(&params.resource_id),
                &ApiError::new(
                    ErrorCode::ValidationError,
                    "proposal summary must not be empty",
                ),
            ));
        }
        let proposal = self
            .services
            .auth
            .create_proposal(
                &principal,
                CreateProposalRequest {
                    resource_kind: params.resource_kind,
                    resource_id: params.resource_id.clone(),
                    summary: params.summary,
                    patch: params.patch,
                },
            )
            .map_err(|e| {
                self.err_res(
                    &principal,
                    "proposal_create",
                    Some(params.resource_kind),
                    Some(&params.resource_id),
                    &e.to_api_error(),
                )
            })?;
        self.ok_res(
            &principal,
            "proposal_create",
            Some(params.resource_kind),
            Some(&params.resource_id),
            false,
            &proposal,
        )
    }

    #[tool(
        name = "proposals_list",
        description = "List staged AgentProposals (Agents only see proposals they authored or hold Read grants for)"
    )]
    pub async fn proposals_list(
        &self,
        ctx: RequestContext<RoleServer>,
        Parameters(params): Parameters<ProposalsListParams>,
    ) -> Result<CallToolResult, ErrorData> {
        let principal = self.resolve_principal(&ctx)?;
        let proposals = self
            .services
            .auth
            .list_proposals_for(&principal, params.status)
            .map_err(|e| self.err_meta(&principal, "proposals_list", &e.to_api_error()))?;
        self.ok_meta(
            &principal,
            "proposals_list",
            &ProposalsEnvelope { proposals },
        )
    }
}
