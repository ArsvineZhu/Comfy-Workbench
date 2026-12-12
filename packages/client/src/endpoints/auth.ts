import type {
  AgentAuditEntry,
  AgentGrant,
  AgentProposal,
  AgentProposalStatus,
  AgentTokenSummary,
  ApplyProposalResponse,
  AuthSessionLogoutResponse,
  AuthSessionRequest,
  AuthSessionResponse,
  AuthWhoamiResponse,
  BatchCreateProposalsPayload,
  BatchCreateProposalsResponse,
  BatchResolveProposalsPayload,
  BatchResolveProposalsResponse,
  CreateGrantPayload,
  CreateProposalPayload,
  MintTokenRequest,
  MintTokenResponse,
  PurgeCountResponse,
  RevokeAllTokensResponse,
  RevokeResourceResponse,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createAuthEndpoints(client: WorkbenchClient) {
  return {
    loginSession(
      payload: AuthSessionRequest,
      signal?: AbortSignal,
    ): Promise<AuthSessionResponse> {
      return client.post<AuthSessionResponse>("/api/auth/session", payload, { signal });
    },

    logoutSession(signal?: AbortSignal): Promise<AuthSessionLogoutResponse> {
      return client.delete<AuthSessionLogoutResponse>("/api/auth/session", { signal });
    },

    whoami(signal?: AbortSignal): Promise<AuthWhoamiResponse> {
      return client.get<AuthWhoamiResponse>("/api/auth/whoami", { signal });
    },

    listTokens(signal?: AbortSignal): Promise<AgentTokenSummary[]> {
      return client.get<AgentTokenSummary[]>("/api/auth/tokens", { signal });
    },

    mintToken(payload: MintTokenRequest, signal?: AbortSignal): Promise<MintTokenResponse> {
      return client.post<MintTokenResponse>("/api/auth/tokens", payload, { signal });
    },

    revokeToken(tokenId: string, signal?: AbortSignal): Promise<RevokeResourceResponse> {
      return client.delete<RevokeResourceResponse>(
        `/api/auth/tokens/${encodeURIComponent(tokenId)}`,
        { signal },
      );
    },

    revokeAllTokens(signal?: AbortSignal): Promise<RevokeAllTokensResponse> {
      return client.post<RevokeAllTokensResponse>("/api/auth/tokens/revoke-all", undefined, {
        signal,
      });
    },

    purgeRevokedTokens(signal?: AbortSignal): Promise<PurgeCountResponse> {
      return client.delete<PurgeCountResponse>("/api/auth/tokens/revoked", { signal });
    },

    listGrants(tokenId?: string, signal?: AbortSignal): Promise<AgentGrant[]> {
      return client.get<AgentGrant[]>("/api/auth/grants", {
        query: { tokenId },
        signal,
      });
    },

    createGrant(payload: CreateGrantPayload, signal?: AbortSignal): Promise<AgentGrant> {
      return client.post<AgentGrant>("/api/auth/grants", payload, { signal });
    },

    revokeGrant(grantId: string, signal?: AbortSignal): Promise<RevokeResourceResponse> {
      return client.delete<RevokeResourceResponse>(
        `/api/auth/grants/${encodeURIComponent(grantId)}`,
        { signal },
      );
    },

    listProposals(
      status?: AgentProposalStatus,
      signal?: AbortSignal,
    ): Promise<AgentProposal[]> {
      return client.get<AgentProposal[]>("/api/auth/proposals", {
        query: { status },
        signal,
      });
    },

    createProposal(payload: CreateProposalPayload, signal?: AbortSignal): Promise<AgentProposal> {
      return client.post<AgentProposal>("/api/auth/proposals", payload, { signal });
    },

    createProposalsBatch(
      payload: BatchCreateProposalsPayload,
      signal?: AbortSignal,
    ): Promise<BatchCreateProposalsResponse> {
      return client.post<BatchCreateProposalsResponse>("/api/auth/proposals/batch", payload, {
        signal,
      });
    },

    applyProposal(proposalId: string, signal?: AbortSignal): Promise<ApplyProposalResponse> {
      return client.post<ApplyProposalResponse>(
        `/api/auth/proposals/${encodeURIComponent(proposalId)}/apply`,
        undefined,
        { signal },
      );
    },

    applyProposalsBatch(
      payload: BatchResolveProposalsPayload,
      signal?: AbortSignal,
    ): Promise<BatchResolveProposalsResponse> {
      return client.post<BatchResolveProposalsResponse>(
        "/api/auth/proposals/batch-apply",
        payload,
        { signal },
      );
    },

    discardProposal(proposalId: string, signal?: AbortSignal): Promise<AgentProposal> {
      return client.post<AgentProposal>(
        `/api/auth/proposals/${encodeURIComponent(proposalId)}/discard`,
        undefined,
        { signal },
      );
    },

    discardProposalsBatch(
      payload: BatchResolveProposalsPayload,
      signal?: AbortSignal,
    ): Promise<BatchResolveProposalsResponse> {
      return client.post<BatchResolveProposalsResponse>(
        "/api/auth/proposals/batch-discard",
        payload,
        { signal },
      );
    },

    listAudit(limit?: number, signal?: AbortSignal): Promise<AgentAuditEntry[]> {
      return client.get<AgentAuditEntry[]>("/api/auth/audit", {
        query: { limit },
        signal,
      });
    },

    clearAudit(signal?: AbortSignal): Promise<PurgeCountResponse> {
      return client.delete<PurgeCountResponse>("/api/auth/audit", { signal });
    },
  };
}
