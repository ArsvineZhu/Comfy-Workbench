import type {
  DictionaryLintRequest,
  DictionaryLookupRequest,
  DictionarySearchResult,
  JsonValue,
  LintDiagnostic,
  TagLookupResult,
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

    getLintRules(signal?: AbortSignal): Promise<JsonValue> {
      return client.get<JsonValue>("/api/dictionary/lint-rules", { signal });
    },

    updateLintRules(payload: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
      return client.put<JsonValue>("/api/dictionary/lint-rules", payload, { signal });
    },

    addWhitelistTag(tag: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.post<{ ok: boolean }>("/api/dictionary/whitelist", { tag }, { signal });
    },
  };
}
