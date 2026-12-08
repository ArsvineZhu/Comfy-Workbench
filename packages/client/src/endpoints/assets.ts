import type {
  AssetDetail,
  AssetSummary,
  AssetUserTag,
  AssetUserTagState,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface UpdateAssetTagPayload {
  tag: string;
  state: AssetUserTagState;
}

export function createAssetsEndpoints(client: WorkbenchClient) {
  return {
    listAssets(limit?: number, signal?: AbortSignal): Promise<AssetSummary[]> {
      return client.get<AssetSummary[]>("/api/assets", { query: { limit }, signal });
    },

    importAsset(
      bytes: Blob | ArrayBuffer | Uint8Array,
      contentType?: string,
      signal?: AbortSignal,
    ): Promise<AssetSummary> {
      return client.uploadBinary<AssetSummary>("/api/assets/import", bytes, contentType, {
        signal,
      });
    },

    getAsset(sha256: string, signal?: AbortSignal): Promise<AssetDetail> {
      return client.get<AssetDetail>(`/api/assets/${encodeURIComponent(sha256)}`, { signal });
    },

    updateAssetTag(
      sha256: string,
      payload: UpdateAssetTagPayload,
      signal?: AbortSignal,
    ): Promise<AssetUserTag> {
      return client.put<AssetUserTag>(
        `/api/assets/${encodeURIComponent(sha256)}/tags`,
        payload,
        { signal },
      );
    },
  };
}
