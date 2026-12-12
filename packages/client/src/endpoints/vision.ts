import type {
  AssetNsfwVerdict,
  AssetPalette,
  CharacterColorsResponse,
  DetectWatermarksPayload,
  DetectWatermarksResponse,
  ExtractedCharacterColorsResponse,
  JobSnapshot,
  NsfwCheckResponse,
  OkResponse,
  RecomputePalettePayload,
  SignedAssetSummary,
  VisionAnalysisResult,
  VisionAnalyzePayload,
  WatermarkRegionRect,
  WatermarksResponse,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createVisionEndpoints(client: WorkbenchClient) {
  return {
    listWorkspace(signal?: AbortSignal): Promise<SignedAssetSummary[]> {
      return client.get<SignedAssetSummary[]>("/api/vision/workspace", { signal });
    },

    addToWorkspace(sha256: string, signal?: AbortSignal): Promise<SignedAssetSummary> {
      return client.post<SignedAssetSummary>("/api/vision/workspace", { sha256 }, { signal });
    },

    importToWorkspace(
      bytes: Blob | ArrayBuffer | Uint8Array,
      contentType?: string,
      signal?: AbortSignal,
    ): Promise<SignedAssetSummary> {
      return client.uploadBinary<SignedAssetSummary>("/api/vision/workspace", bytes, contentType, {
        signal,
      });
    },

    removeFromWorkspace(sha256: string, signal?: AbortSignal): Promise<OkResponse> {
      return client.delete<OkResponse>(
        `/api/vision/workspace/${encodeURIComponent(sha256)}`,
        { signal },
      );
    },

    getCharacterColors(
      sha256: string,
      signal?: AbortSignal,
    ): Promise<CharacterColorsResponse> {
      return client.get<CharacterColorsResponse>(
        `/api/vision/character-colors/${encodeURIComponent(sha256)}`,
        { signal },
      );
    },

    extractCharacterColors(
      sha256: string,
      reuseCached = false,
      signal?: AbortSignal,
    ): Promise<ExtractedCharacterColorsResponse> {
      return client.post<ExtractedCharacterColorsResponse>(
        `/api/vision/character-colors/${encodeURIComponent(sha256)}`,
        { reuseCached },
        { signal },
      );
    },

    getWatermarks(sha256: string, signal?: AbortSignal): Promise<WatermarksResponse> {
      return client.get<WatermarksResponse>(
        `/api/vision/watermarks/${encodeURIComponent(sha256)}`,
        { signal },
      );
    },

    detectWatermarks(
      sha256: string,
      payload?: DetectWatermarksPayload,
      signal?: AbortSignal,
    ): Promise<DetectWatermarksResponse> {
      return client.post<DetectWatermarksResponse>(
        `/api/vision/watermarks/${encodeURIComponent(sha256)}/detect`,
        payload ?? {},
        { signal },
      );
    },

    dismissWatermarkSuggestions(sha256: string, signal?: AbortSignal): Promise<OkResponse> {
      return client.delete<OkResponse>(
        `/api/vision/watermarks/${encodeURIComponent(sha256)}/suggestions`,
        { signal },
      );
    },

    analyze(payload: VisionAnalyzePayload, signal?: AbortSignal): Promise<VisionAnalysisResult> {
      return client.post<VisionAnalysisResult>("/api/vision/analyze", payload, { signal });
    },

    recomputePalette(
      payload: RecomputePalettePayload,
      signal?: AbortSignal,
    ): Promise<AssetPalette> {
      return client.post<AssetPalette>("/api/vision/recompute-palette", payload, { signal });
    },

    saveWatermarkRegions(
      sha256: string,
      regions: WatermarkRegionRect[],
      signal?: AbortSignal,
    ): Promise<WatermarkRegionRect[]> {
      return client.put<WatermarkRegionRect[]>(
        `/api/assets/${encodeURIComponent(sha256)}/watermarks`,
        { regions },
        { signal },
      );
    },

    checkNsfw(shas: string[], signal?: AbortSignal): Promise<NsfwCheckResponse> {
      return client.post<NsfwCheckResponse>("/api/vision/nsfw/check", { shas }, { signal });
    },

    setNsfwOverride(
      sha256: string,
      isNsfw: boolean,
      signal?: AbortSignal,
    ): Promise<AssetNsfwVerdict> {
      return client.put<AssetNsfwVerdict>(
        `/api/vision/nsfw/${encodeURIComponent(sha256)}`,
        { isNsfw },
        { signal },
      );
    },

    enqueueNsfwScan(sha256s: string[], signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/vision/nsfw-scan", { sha256s }, { signal });
    },
  };
}
