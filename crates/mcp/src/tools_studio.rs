use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData, tool, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use workbench_auth::CreateProposalRequest;
use workbench_contracts::{
    AccessLevel, AgentProposalPatch, AgentProposalStatus, ApiError, ErrorCode, ResourceKind,
};

use crate::auth_ctx::{audit_and_map_err, ok_structured};
use crate::envelopes::{CollectionsEnvelope, ProposalsEnvelope};
use crate::error::{api_error_from_auth, api_error_from_workflow};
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
        let collections = match self.services.workflows.list_collections(&principal) {
            Ok(list) => list,
            Err(err) => {
                let api_err = api_error_from_workflow(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "collections_list",
                    Some(ResourceKind::Collection),
                    None,
                    &api_err,
                ));
            }
        };
        let payload = CollectionsEnvelope { collections };
        ok_structured(
            &self.services,
            &principal,
            "collections_list",
            Some(ResourceKind::Collection),
            None,
            false,
            &payload,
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
        let stored = match self
            .services
            .workflows
            .get_collection(&principal, &params.collection_id)
        {
            Ok(col) => col,
            Err(err) => {
                let api_err = api_error_from_workflow(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "collection_get",
                    Some(ResourceKind::Collection),
                    Some(&params.collection_id),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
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
        let compiled = match self.services.workflows.compile_scene_prompt(
            &principal,
            &params.collection_id,
            params.scene_id.as_deref(),
        ) {
            Ok(res) => res,
            Err(err) => {
                let api_err = api_error_from_workflow(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "scene_compile_prompt",
                    Some(ResourceKind::Collection),
                    Some(&params.collection_id),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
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
            let api_err = ApiError::new(
                ErrorCode::ValidationError,
                "proposal summary must not be empty",
            );
            return Err(audit_and_map_err(
                &self.services,
                &principal,
                "proposal_create",
                Some(params.resource_kind),
                Some(&params.resource_id),
                &api_err,
            ));
        }
        let proposal = match self.services.auth.create_proposal(
            &principal,
            CreateProposalRequest {
                resource_kind: params.resource_kind,
                resource_id: params.resource_id.clone(),
                summary: params.summary,
                patch: params.patch,
            },
        ) {
            Ok(p) => p,
            Err(err) => {
                let api_err = api_error_from_auth(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "proposal_create",
                    Some(params.resource_kind),
                    Some(&params.resource_id),
                    &api_err,
                ));
            }
        };
        ok_structured(
            &self.services,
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
        let all = match self.services.auth.list_proposals(params.status) {
            Ok(list) => list,
            Err(err) => {
                let api_err = api_error_from_auth(&err);
                return Err(audit_and_map_err(
                    &self.services,
                    &principal,
                    "proposals_list",
                    None,
                    None,
                    &api_err,
                ));
            }
        };
        let visible: Vec<_> = if principal.is_owner() {
            all
        } else {
            all.into_iter()
                .filter(|prop| {
                    prop.token_id == principal.id()
                        || self
                            .services
                            .auth
                            .check_access(
                                &principal,
                                prop.resource_kind,
                                &prop.resource_id,
                                AccessLevel::Read,
                            )
                            .is_ok()
                })
                .collect()
        };
        let payload = ProposalsEnvelope { proposals: visible };
        ok_structured(
            &self.services,
            &principal,
            "proposals_list",
            None,
            None,
            false,
            &payload,
        )
    }
}
