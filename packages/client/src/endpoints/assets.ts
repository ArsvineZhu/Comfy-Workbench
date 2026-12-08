import type {
  AssetDetail,
  AssetSummary,
  AssetUserTag,
  AssetUserTagState,
  MediaSignedUrls,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface SignedAssetSummary extends AssetSummary {
  imageUrl?: string;
  thumbUrl?: string;
  maskUrl?: string | null;
}

export interface SignedMediaUrlsWithMask extends MediaSignedUrls {
  maskUrl?: string | null;
}

export interface UpdateAssetTagPayload {
  tag: string;
  state: AssetUserTagState;
}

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

    getSignedUrls(sha256: string, signal?: AbortSignal): Promise<SignedMediaUrlsWithMask> {
      return client.get<SignedMediaUrlsWithMask>(
        `/api/assets/${encodeURIComponent(sha256)}/signed-urls`,
        { signal },
      );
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
