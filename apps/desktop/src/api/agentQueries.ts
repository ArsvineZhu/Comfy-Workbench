import { queryOptions } from "@tanstack/react-query";
import type { AgentProposalStatus } from "@comfy-workbench/protocol";
import { workbenchApi } from "./http";

export const agentKeys = {
  all: ["agent"] as const,
  tokens: ["agent", "tokens"] as const,
  grants: (tokenId?: string) => (tokenId ? (["agent", "grants", tokenId] as const) : (["agent", "grants"] as const)),
  proposals: (status?: AgentProposalStatus) =>
    status ? (["agent", "proposals", status] as const) : (["agent", "proposals"] as const),
  audit: (limit = 50) => ["agent", "audit", limit] as const,
  rawJobs: ["agent", "jobs"] as const,
};

export const agentQueries = {
  tokens: () =>
    queryOptions({
      queryKey: agentKeys.tokens,
      queryFn: ({ signal }) => workbenchApi.auth.listTokens(signal),
    }),
  grants: (tokenId?: string) =>
    queryOptions({
      queryKey: agentKeys.grants(tokenId),
      queryFn: ({ signal }) => workbenchApi.auth.listGrants(tokenId, signal),
    }),
  proposals: (status?: AgentProposalStatus) =>
    queryOptions({
      queryKey: agentKeys.proposals(status),
      queryFn: ({ signal }) => workbenchApi.auth.listProposals(status, signal),
    }),
  audit: (limit = 50) =>
    queryOptions({
      queryKey: agentKeys.audit(limit),
      queryFn: ({ signal }) => workbenchApi.auth.listAudit(limit, signal),
    }),
  rawJobs: (limit = 50) =>
    queryOptions({
      queryKey: agentKeys.rawJobs,
      queryFn: ({ signal }) => workbenchApi.jobs.listJobs(limit, signal),
    }),
};
