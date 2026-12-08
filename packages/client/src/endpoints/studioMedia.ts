import type { JsonValue } from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface StudioMediaImagesQuery {
  scope: "output" | "input";
  q?: string;
  offset?: number;
  limit?: number;
  source?: "all" | "stored" | "remote";
  instance?: string;
  refresh?: boolean;
}

export function createStudioMediaEndpoints(client: WorkbenchClient) {
  return {
    listImages(query: StudioMediaImagesQuery, signal?: AbortSignal): Promise<JsonValue> {
      return client.get<JsonValue>("/api/studio/media/images", {
        query: {
          scope: query.scope,
          q: query.q ?? "",
          offset: query.offset ?? 0,
          limit: query.limit ?? 60,
          source: query.source ?? "all",
          instance: query.instance ?? "",
          refresh: query.refresh ? 1 : 0,
        },
        signal,
      });
    },

    getMetadata(
      params: { scope: "output" | "input"; path: string; sha256?: string | null; instance?: string },
      signal?: AbortSignal,
    ): Promise<JsonValue> {
      return client.get<JsonValue>("/api/studio/media/metadata", {
        query: {
          scope: params.scope,
          path: params.path,
          sha256: params.sha256 ?? undefined,
          instance: params.instance ?? undefined,
        },
        signal,
      });
    },

    deleteFile(scope: "output" | "input", path: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.delete<{ ok: boolean }>("/api/studio/media/file", {
        query: { scope, path },
        signal,
      });
    },

    stageOutput(payload: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
      return client.post<JsonValue>("/api/studio/media/stage-output", payload, { signal });
    },

    upload(
      bytes: Blob | ArrayBuffer | Uint8Array,
      contentType?: string,
      instance?: string,
      signal?: AbortSignal,
    ): Promise<JsonValue> {
      return client.uploadBinary<JsonValue>("/api/studio/media/upload", bytes, contentType, {
        query: instance ? { instance } : undefined,
        signal,
      });
    },

    sync(instance?: string, signal?: AbortSignal): Promise<JsonValue> {
      return client.post<JsonValue>("/api/studio/media/sync", { instance }, { signal });
    },

    listModels(
      params: { kind: "lora" | "checkpoint"; q?: string; refresh?: boolean; instance?: string },
      signal?: AbortSignal,
    ): Promise<JsonValue> {
      return client.get<JsonValue>("/api/studio/media/models", {
        query: {
          kind: params.kind,
          q: params.q ?? "",
          instance: params.instance ?? "",
          refresh: params.refresh ? 1 : 0,
        },
        signal,
      });
    },
  };
}
