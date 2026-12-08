import type {
  AssetPalette,
  JobSnapshot,
  VisionAnalysisResult,
  VisionAnalyzeRequest,
  WatermarkRegionRect,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface VisionAnalyzePayload extends VisionAnalyzeRequest {
  sha256: string;
}

export interface RecomputePalettePayload {
  sha256: string;
  useSubjectMask: boolean;
  threshold?: number;
  colorCount?: number;
}

export function createVisionEndpoints(client: WorkbenchClient) {
  return {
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

    enqueueNsfwScan(sha256s: string[], signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/vision/nsfw-scan", { sha256s }, { signal });
    },
  };
}
