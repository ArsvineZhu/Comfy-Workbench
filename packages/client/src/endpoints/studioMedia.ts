import type {
  AddMediaToVisionResponse,
  DeleteMediaFileResponse,
  StageOutputPayload,
  StageOutputResponse,
  StudioMediaListResponse,
  StudioMediaMetadataResponse,
  StudioMediaModelsResponse,
  SyncMediaPayload,
  SyncMediaResponse,
  UploadMediaResponse,
  VisionImportPayload,
} from "@comfy-workbench/protocol";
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

export interface DeleteStudioMediaQuery {
  scope?: "output" | "input";
  path?: string;
  sha256?: string;
}

export function createStudioMediaEndpoints(client: WorkbenchClient) {
  return {
    listImages(
      query: StudioMediaImagesQuery,
      signal?: AbortSignal,
    ): Promise<StudioMediaListResponse> {
      return client.get<StudioMediaListResponse>("/api/studio/media/images", {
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
    ): Promise<StudioMediaMetadataResponse> {
      return client.get<StudioMediaMetadataResponse>("/api/studio/media/metadata", {
        query: {
          scope: params.scope,
          path: params.path,
          sha256: params.sha256 ?? undefined,
          instance: params.instance ?? undefined,
        },
        signal,
      });
    },

    deleteFile(
      params: DeleteStudioMediaQuery,
      signal?: AbortSignal,
    ): Promise<DeleteMediaFileResponse> {
      return client.delete<DeleteMediaFileResponse>("/api/studio/media/file", {
        query: {
          scope: params.scope,
          path: params.path,
          sha256: params.sha256,
        },
        signal,
      });
    },

    stageOutput(
      payload: StageOutputPayload,
      signal?: AbortSignal,
    ): Promise<StageOutputResponse> {
      return client.post<StageOutputResponse>("/api/studio/media/stage-output", payload, { signal });
    },

    upload(
      bytes: Blob | ArrayBuffer | Uint8Array,
      contentType?: string,
      instance?: string,
      signal?: AbortSignal,
    ): Promise<UploadMediaResponse> {
      return client.uploadBinary<UploadMediaResponse>("/api/studio/media/upload", bytes, contentType, {
        query: instance ? { instance } : undefined,
        signal,
      });
    },

    sync(
      payload?: string | SyncMediaPayload,
      signal?: AbortSignal,
    ): Promise<SyncMediaResponse> {
      const body: SyncMediaPayload =
        typeof payload === "string" ? { instance: payload } : (payload ?? {});
      return client.post<SyncMediaResponse>("/api/studio/media/sync", body, { signal });
    },

    listModels(
      params: { kind: "lora" | "checkpoint"; q?: string; refresh?: boolean; instance?: string },
      signal?: AbortSignal,
    ): Promise<StudioMediaModelsResponse> {
      return client.get<StudioMediaModelsResponse>("/api/studio/media/models", {
        query: {
          kind: params.kind,
          q: params.q ?? "",
          instance: params.instance ?? "",
          refresh: params.refresh ? 1 : 0,
        },
        signal,
      });
    },

    addToVision(
      payload: VisionImportPayload,
      signal?: AbortSignal,
    ): Promise<AddMediaToVisionResponse> {
      return client.post<AddMediaToVisionResponse>("/api/studio/media/vision", payload, { signal });
    },
  };
}
