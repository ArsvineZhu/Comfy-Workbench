import type {
  CustomTagsResponse,
  DictionaryLintRequest,
  DictionaryLookupRequest,
  DictionarySearchResult,
  LintDiagnostic,
  LintRulesDocument,
  TagLookupResult,
  WhitelistTagRequest,
  WhitelistTagResponse,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface DictionarySearchParams {
  q: string;
  limit?: number;
  category?: string;
}

export function createDictionaryEndpoints(client: WorkbenchClient) {
  return {
    search(params: DictionarySearchParams, signal?: AbortSignal): Promise<DictionarySearchResult> {
      return client.get<DictionarySearchResult>("/api/dictionary/search", {
        query: {
          q: params.q,
          limit: params.limit,
          category: params.category,
        },
        signal,
      });
    },

    lookup(
      payload: string[] | DictionaryLookupRequest,
      signal?: AbortSignal,
    ): Promise<TagLookupResult> {
      const body: DictionaryLookupRequest = Array.isArray(payload) ? { tags: payload } : payload;
      return client.post<TagLookupResult>("/api/dictionary/lookup", body, { signal });
    },

    lint(
      payload: string | DictionaryLintRequest,
      signal?: AbortSignal,
    ): Promise<LintDiagnostic[]> {
      const body: DictionaryLintRequest =
        typeof payload === "string" ? { prompt: payload } : payload;
      return client.post<LintDiagnostic[]>("/api/dictionary/lint", body, { signal });
    },

    getLintRules(signal?: AbortSignal): Promise<LintRulesDocument> {
      return client.get<LintRulesDocument>("/api/dictionary/lint-rules", { signal });
    },

    updateLintRules(
      payload: LintRulesDocument,
      signal?: AbortSignal,
    ): Promise<LintRulesDocument> {
      return client.put<LintRulesDocument>("/api/dictionary/lint-rules", payload, { signal });
    },

    getCustomTags(signal?: AbortSignal): Promise<CustomTagsResponse> {
      return client.get<CustomTagsResponse>("/api/dictionary/custom-tags", { signal });
    },

    addWhitelistTag(
      payload: string | WhitelistTagRequest,
      signal?: AbortSignal,
    ): Promise<WhitelistTagResponse> {
      const body: WhitelistTagRequest = typeof payload === "string" ? { tag: payload } : payload;
      return client.post<WhitelistTagResponse>("/api/dictionary/whitelist", body, { signal });
    },
  };
}
