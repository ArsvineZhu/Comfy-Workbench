import type {
  AssetDetail,
  SignedAssetSummary,
  SignedMediaUrlsResponse,
  UpdateAssetTagsPayload,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createAssetsEndpoints(client: WorkbenchClient) {
  return {
    listAssets(limit?: number, signal?: AbortSignal): Promise<SignedAssetSummary[]> {
      return client.get<SignedAssetSummary[]>("/api/assets", { query: { limit }, signal });
    },

    importAsset(
      bytes: Blob | ArrayBuffer | Uint8Array,
      contentType?: string,
      signal?: AbortSignal,
    ): Promise<SignedAssetSummary> {
      return client.uploadBinary<SignedAssetSummary>("/api/assets/import", bytes, contentType, {
        signal,
      });
    },

    getAsset(sha256: string, signal?: AbortSignal): Promise<AssetDetail> {
      return client.get<AssetDetail>(`/api/assets/${encodeURIComponent(sha256)}`, { signal });
    },

    getSignedUrls(sha256: string, signal?: AbortSignal): Promise<SignedMediaUrlsResponse> {
      return client.get<SignedMediaUrlsResponse>(
        `/api/assets/${encodeURIComponent(sha256)}/signed-urls`,
        { signal },
      );
    },

    updateAssetTag(
      sha256: string,
      payload: Partial<UpdateAssetTagsPayload>,
      signal?: AbortSignal,
    ): Promise<AssetDetail> {
      return client.put<AssetDetail>(
        `/api/assets/${encodeURIComponent(sha256)}/tags`,
        payload,
        { signal },
      );
    },
  };
}
