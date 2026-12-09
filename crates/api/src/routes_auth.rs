use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::routing::{delete, get, post};
use serde::Deserialize;
use workbench_auth::{CreateGrantRequest, CreateProposalRequest};
use workbench_contracts::{
    AgentAuditEntry, AgentGrant, AgentProposal, AgentProposalPatch, AgentProposalStatus,
    AgentTokenSummary, ApplyProposalResponse, CreateGrantPayload, CreateProposalPayload,
    MintTokenRequest, MintTokenResponse, Principal, ResourceKind, RevokeAllTokensResponse,
    RevokeResourceResponse,
};

use crate::error::{ApiResponseError, ApiResult};
use crate::middleware::{ApiState, AuthPrincipal, require_owner};
use crate::routes_workflows::emit_collection_updated;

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
        .route("/api/auth/tokens", get(list_tokens).post(mint_token))
        .route("/api/auth/tokens/revoke-all", post(revoke_all_tokens))
        .route("/api/auth/tokens/{id}", delete(revoke_token))
        .route("/api/auth/grants", get(list_grants).post(create_grant))
        .route("/api/auth/grants/{id}", delete(revoke_grant))
        .route(
            "/api/auth/proposals",
            get(list_proposals).post(create_proposal),
        )
        .route("/api/auth/proposals/{id}/apply", post(apply_proposal))
        .route("/api/auth/proposals/{id}/discard", post(discard_proposal))
        .route("/api/auth/audit", get(list_audit))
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
    let mut proposals = state.services.auth.list_proposals(query.status)?;
    if let Principal::Agent { token_id, .. } = &principal {
        proposals.retain(|p| p.token_id == *token_id);
    }
    Ok(Json(proposals))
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

async fn apply_proposal(
    State(state): State<ApiState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<String>,
) -> ApiResult<Json<ApplyProposalResponse>> {
    require_owner(&principal)?;
    let existing = state
        .services
        .auth
        .list_proposals(Some(AgentProposalStatus::Pending))?
        .into_iter()
        .find(|p| p.id == id);

    if let Some(prop) = existing {
        match &prop.patch {
            AgentProposalPatch::SetCaptionOverride { .. }
                if prop.resource_kind == ResourceKind::LoraProject =>
            {
                let proposal = state
                    .services
                    .training
                    .apply_caption_proposal(&principal, &id)?;
                return Ok(Json(ApplyProposalResponse {
                    proposal,
                    collection: None,
                }));
            }
            AgentProposalPatch::PatchScene { .. }
                if matches!(
                    prop.resource_kind,
                    ResourceKind::Collection | ResourceKind::Scene
                ) =>
            {
                let stored = state.services.workflows.apply_scene_proposal_patch(
                    &principal,
                    prop.resource_kind,
                    &prop.resource_id,
                    &prop.patch,
                )?;
                emit_collection_updated(&state.services, &stored);
                let proposal = state
                    .services
                    .auth
                    .resolve_proposal(&id, AgentProposalStatus::Applied)?;
                return Ok(Json(ApplyProposalResponse {
                    proposal,
                    collection: Some(stored),
                }));
            }
            _ => {}
        }
    }

    let proposal = state
        .services
        .auth
        .resolve_proposal(&id, AgentProposalStatus::Applied)?;
    Ok(Json(ApplyProposalResponse {
        proposal,
        collection: None,
    }))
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
