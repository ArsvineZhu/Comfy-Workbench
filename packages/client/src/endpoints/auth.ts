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
  CreateGrantPayload,
  CreateProposalPayload,
  MintTokenRequest,
  MintTokenResponse,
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

    applyProposal(proposalId: string, signal?: AbortSignal): Promise<ApplyProposalResponse> {
      return client.post<ApplyProposalResponse>(
        `/api/auth/proposals/${encodeURIComponent(proposalId)}/apply`,
        undefined,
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

    listAudit(limit?: number, signal?: AbortSignal): Promise<AgentAuditEntry[]> {
      return client.get<AgentAuditEntry[]>("/api/auth/audit", {
        query: { limit },
        signal,
      });
    },
  };
}
