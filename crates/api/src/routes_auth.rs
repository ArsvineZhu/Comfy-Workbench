use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{delete, get, post};
use serde::Deserialize;
use workbench_auth::{CreateGrantRequest, CreateProposalRequest};
use workbench_contracts::{
    AgentAuditEntry, AgentGrant, AgentProposal, AgentProposalStatus, AgentTokenSummary,
    ApplyProposalResponse, AuthWhoamiResponse, BatchCreateProposalsPayload,
    BatchCreateProposalsResponse, BatchResolveProposalsPayload, BatchResolveProposalsResponse,
    CreateGrantPayload, CreateProposalPayload, MintTokenRequest, MintTokenResponse, Principal,
    PurgeCountResponse, RevokeAllTokensResponse, RevokeResourceResponse,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantsQuery {
    token_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProposalsQuery {
    status: Option<AgentProposalStatus>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuditQuery {
    limit: Option<usize>,
}

pub fn router() -> Router<ApiState> {
    Router::new()
        .route("/api/auth/whoami", get(whoami))
        .route("/api/auth/tokens", get(list_tokens).post(mint_token))
        .route("/api/auth/tokens/revoke-all", post(revoke_all_tokens))
        .route("/api/auth/tokens/revoked", delete(purge_revoked_tokens))
        .route("/api/auth/tokens/{id}", delete(revoke_token))
        .route("/api/auth/grants", get(list_grants).post(create_grant))
        .route("/api/auth/grants/{id}", delete(revoke_grant))
        .route(
            "/api/auth/proposals",
            get(list_proposals).post(create_proposal),
        )
        .route("/api/auth/proposals/batch", post(create_proposals_batch))
        .route(
            "/api/auth/proposals/batch-apply",
            post(apply_proposals_batch),
        )
        .route(
            "/api/auth/proposals/batch-discard",
            post(discard_proposals_batch),
        )
        .route("/api/auth/proposals/{id}/apply", post(apply_proposal))
        .route("/api/auth/proposals/{id}/discard", post(discard_proposal))
        .route("/api/auth/audit", get(list_audit).delete(clear_audit))
}

async fn whoami(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<AuthWhoamiResponse>> {
    let (token_name, grants, pending_count) = match &principal {
        Principal::Owner => (
            None,
            Vec::new(),
            state
                .services
                .auth
                .list_proposals(Some(AgentProposalStatus::Pending))?
                .len(),
        ),
        Principal::Agent { token_id, .. } => (
            state.services.auth.get_token_name(token_id)?,
            state.services.auth.list_grants(Some(token_id))?,
            state
                .services
                .auth
                .list_proposals_for(&principal, Some(AgentProposalStatus::Pending))?
                .len(),
        ),
    };
    let endpoints = vec![
        "GET /api/auth/whoami".to_owned(),
        "GET /api/studio/collections | GET /api/studio/collections/{id} | POST /api/studio/collections/{id}/scenes/{scene_id}/compile".to_owned(),
        "GET /api/assets | GET /api/assets/{sha} | GET /api/assets/{sha}/signed-urls | POST /api/vision/{analyze,nsfw/check}".to_owned(),
        "GET /api/lora/projects | GET /api/lora/projects/{name} | POST /api/lora/projects/{name}/{audit,plan,prepare,watermark-scan}".to_owned(),
        "GET /api/lora/projects/{name}/colab/readiness | POST /api/lora/projects/{name}/colab/{train,auto-train,attach,deploy}".to_owned(),
        "GET /api/compute/{instances,status,preflight} | PUT /api/compute/active | POST /api/compute/colab/{up,stop,tunnel,sync,fetch-models,share}".to_owned(),
        "GET /api/jobs | GET /api/jobs/{id}/logs | POST /api/jobs/{id}/cancel".to_owned(),
        "POST /api/auth/proposals | POST /api/auth/proposals/batch".to_owned(),
        "CLI: workbench agent|collections|assets|vision|lora|compute|jobs|runs|workflows|dict|models".to_owned(),
        "MCP: workbench mcp --agent-token <cw_ag_...> | Streamable HTTP /mcp".to_owned(),
    ];
    Ok(Json(AuthWhoamiResponse {
        principal,
        token_name,
        grants,
        pending_proposal_count: u32::try_from(pending_count).unwrap_or(u32::MAX),
        endpoints,
    }))
}

async fn list_tokens(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<Vec<AgentTokenSummary>>> {
    require_owner(&principal)?;
    Ok(Json(state.services.auth.list_tokens()?))
}

async fn mint_token(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<MintTokenRequest>,
) -> ApiResult<Json<MintTokenResponse>> {
    require_owner(&principal)?;
    if req.name.trim().is_empty() {
        return Err(ApiResponseError::bad_request(
            "token name must not be empty",
        ));
    }
    let minted =
        state
            .services
            .auth
            .mint_token(req.name.trim(), req.capabilities, req.expires_at)?;
    Ok(Json(MintTokenResponse {
        token: minted.token,
        summary: minted.summary,
    }))
}

async fn revoke_token(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<RevokeResourceResponse>> {
    require_owner(&principal)?;
    let revoked = state.services.auth.revoke_token(&id)?;
    Ok(Json(RevokeResourceResponse {
        ok: revoked,
        revoked,
        id,
    }))
}

async fn revoke_all_tokens(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<RevokeAllTokensResponse>> {
    require_owner(&principal)?;
    let count = state.services.auth.revoke_all_tokens()?;
    Ok(Json(RevokeAllTokensResponse {
        revoked: u32::try_from(count).unwrap_or(u32::MAX),
    }))
}

async fn purge_revoked_tokens(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<PurgeCountResponse>> {
    require_owner(&principal)?;
    let count = state.services.auth.purge_revoked_tokens()?;
    Ok(Json(PurgeCountResponse {
        deleted: u32::try_from(count).unwrap_or(u32::MAX),
    }))
}

async fn list_grants(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<GrantsQuery>,
) -> ApiResult<Json<Vec<AgentGrant>>> {
    require_owner(&principal)?;
    Ok(Json(
        state.services.auth.list_grants(query.token_id.as_deref())?,
    ))
}

async fn create_grant(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateGrantPayload>,
) -> ApiResult<Json<AgentGrant>> {
    require_owner(&principal)?;
    let grant = state.services.auth.grant_resource(CreateGrantRequest {
        token_id: req.token_id,
        resource_kind: req.resource_kind,
        resource_id: req.resource_id,
        access_level: req.access_level,
        media_policy: req.media_policy,
        expires_at: req.expires_at,
    })?;
    Ok(Json(grant))
}

async fn revoke_grant(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<RevokeResourceResponse>> {
    require_owner(&principal)?;
    let revoked = state.services.auth.revoke_grant(&id)?;
    Ok(Json(RevokeResourceResponse {
        ok: revoked,
        revoked,
        id,
    }))
}

async fn list_proposals(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ProposalsQuery>,
) -> ApiResult<Json<Vec<AgentProposal>>> {
    Ok(Json(
        state
            .services
            .auth
            .list_proposals_for(&principal, query.status)?,
    ))
}

async fn create_proposal(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateProposalPayload>,
) -> ApiResult<Json<AgentProposal>> {
    let proposal = state.services.auth.create_proposal(
        &principal,
        CreateProposalRequest {
            resource_kind: req.resource_kind,
            resource_id: req.resource_id,
            summary: req.summary,
            patch: req.patch,
        },
    )?;
    Ok(Json(proposal))
}

async fn create_proposals_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<BatchCreateProposalsPayload>,
) -> ApiResult<Json<BatchCreateProposalsResponse>> {
    let items = req
        .proposals
        .into_iter()
        .map(|item| CreateProposalRequest {
            resource_kind: item.resource_kind,
            resource_id: item.resource_id,
            summary: item.summary,
            patch: item.patch,
        })
        .collect();
    let proposals = state
        .services
        .auth
        .create_proposals_batch(&principal, items)?;
    Ok(Json(BatchCreateProposalsResponse { proposals }))
}

async fn apply_proposals_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<BatchResolveProposalsPayload>,
) -> ApiResult<Json<BatchResolveProposalsResponse>> {
    let proposal_ids = state
        .services
        .apply_proposals_batch(&principal, &req.proposal_ids)?;
    Ok(Json(BatchResolveProposalsResponse {
        resolved_count: u32::try_from(proposal_ids.len()).unwrap_or(u32::MAX),
        proposal_ids,
    }))
}

async fn discard_proposals_batch(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<BatchResolveProposalsPayload>,
) -> ApiResult<Json<BatchResolveProposalsResponse>> {
    require_owner(&principal)?;
    let proposal_ids = state
        .services
        .auth
        .discard_proposals_batch(&req.proposal_ids)?;
    Ok(Json(BatchResolveProposalsResponse {
        resolved_count: u32::try_from(proposal_ids.len()).unwrap_or(u32::MAX),
        proposal_ids,
    }))
}

async fn apply_proposal(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<ApplyProposalResponse>> {
    Ok(Json(state.services.apply_proposal(&principal, &id)?))
}

async fn discard_proposal(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<AgentProposal>> {
    require_owner(&principal)?;
    let resolved = state
        .services
        .auth
        .resolve_proposal(&id, AgentProposalStatus::Discarded)?;
    Ok(Json(resolved))
}

async fn list_audit(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<AuditQuery>,
) -> ApiResult<Json<Vec<AgentAuditEntry>>> {
    require_owner(&principal)?;
    Ok(Json(
        state
            .services
            .auth
            .list_audit_entries(query.limit.unwrap_or(100))?,
    ))
}

async fn clear_audit(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
) -> ApiResult<Json<PurgeCountResponse>> {
    require_owner(&principal)?;
    let count = state.services.auth.clear_audit_entries()?;
    Ok(Json(PurgeCountResponse {
        deleted: u32::try_from(count).unwrap_or(u32::MAX),
    }))
}
