import type {
  AssetNsfwVerdict,
  AssetPalette,
  JobSnapshot,
  JsonValue,
  VisionAnalysisResult,
  VisionAnalyzeRequest,
  WatermarkCandidateDto,
  WatermarkRegionRect,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";
import type { SignedAssetSummary } from "./assets";

export interface VisionAnalyzePayload extends VisionAnalyzeRequest {
  sha256: string;
}

export interface RecomputePalettePayload {
  sha256: string;
  useSubjectMask: boolean;
  threshold?: number;
  colorCount?: number;
}

export interface WatermarksResponse {
  maskRects: WatermarkRegionRect[];
  candidates: WatermarkCandidateDto[] | null;
}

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

    removeFromWorkspace(sha256: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.delete<{ ok: boolean }>(
        `/api/vision/workspace/${encodeURIComponent(sha256)}`,
        { signal },
      );
    },

    getCharacterColors(
      sha256: string,
      signal?: AbortSignal,
    ): Promise<{ colors: string[] | null }> {
      return client.get<{ colors: string[] | null }>(
        `/api/vision/character-colors/${encodeURIComponent(sha256)}`,
        { signal },
      );
    },

    extractCharacterColors(
      sha256: string,
      reuseCached = false,
      signal?: AbortSignal,
    ): Promise<{ colors: string[] }> {
      return client.post<{ colors: string[] }>(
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
      signal?: AbortSignal,
    ): Promise<{ candidates: WatermarkCandidateDto[] }> {
      return client.post<{ candidates: WatermarkCandidateDto[] }>(
        `/api/vision/watermarks/${encodeURIComponent(sha256)}/detect`,
        {},
        { signal },
      );
    },

    dismissWatermarkSuggestions(sha256: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.delete<{ ok: boolean }>(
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

    checkNsfw(
      payload: { shas?: string[]; items?: JsonValue[] },
      signal?: AbortSignal,
    ): Promise<{ results: Record<string, AssetNsfwVerdict | null>; enqueuedJobId?: string | null }> {
      return client.post<{
        results: Record<string, AssetNsfwVerdict | null>;
        enqueuedJobId?: string | null;
      }>("/api/vision/nsfw/check", payload, { signal });
    },

    enqueueNsfwScan(sha256s: string[], signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/vision/nsfw-scan", { sha256s }, { signal });
    },
  };
}
