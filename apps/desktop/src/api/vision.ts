import type { NsfwCheckItem, NsfwVerdict } from "@/lib/nsfw";
import { request, uploadImage } from "./http";

export interface AssetSummary {
  sha256: string;
  sourcePath: string;
  resolvedPath?: string;
  width: number;
  height: number;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  imageUrl: string;
  thumbUrl?: string;
  maskUrl: string | null;
  nsfw?: NsfwVerdict | null;
}

export type VisionSource =
  | { sha256: string }
  | { scope: "input" | "output"; path: string; instance?: string };

export interface ImageRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WatermarkCandidate extends ImageRegion {
  confidence: number;
}

interface WatermarkState {
  maskRects: ImageRegion[];
  candidates: WatermarkCandidate[] | null;
}

export interface AssetTag {
  category: string;
  tag: string;
  score: number;
  chinese: string;
  isNsfw: boolean;
}

interface PaletteSwatch {
  hex: string;
  r: number;
  g: number;
  b: number;
  fraction: number;
}

interface AssetPalette {
  isSubject: boolean;
  coverage: number;
  averageHex: string;
  selectedAverageHex: string;
  swatches: PaletteSwatch[];
}

export interface ComputeReceipt {
  backend: "cloud" | "local" | "cached";
  session: string | null;
  fallbackReason: string | null;
}

export interface AssetDetail {
  asset: AssetSummary;
  tags: AssetTag[];
  palette: AssetPalette | null;
  compute?: ComputeReceipt;
}

export type TagGroupId =
  | "nsfw"
  | "subject"
  | "appearance"
  | "wardrobe"
  | "pose"
  | "composition"
  | "scene"
  | "other";

export interface TagTranslationEntry {
  chinese: string;
  isNsfw: boolean;
  group?: TagGroupId;
}

export const visionApi = {
  getCharacterColors: (sha: string) => request<{ colors: string[] | null }>(`/api/vision/character-colors/${sha}`),
  extractCharacterColors: (sha: string, reuseCached = false) => request<{ colors: string[] }>(
    `/api/vision/character-colors/${sha}`, { method: "POST", body: JSON.stringify({ reuseCached }) },
  ),
  getWatermarkRegions: (sha: string) => request<WatermarkState>(`/api/vision/watermarks/${sha}`),
  saveWatermarkRegions: (sha: string, maskRects: ImageRegion[]) => request<{ maskRects: ImageRegion[] }>(
    `/api/vision/watermarks/${sha}`, { method: "PUT", body: JSON.stringify({ maskRects }) },
  ),
  detectWatermarks: (sha: string) => request<{ candidates: WatermarkCandidate[] }>(
    `/api/vision/watermarks/${sha}/detect`, { method: "POST", body: "{}" },
  ),
  dismissWatermarkSuggestions: (sha: string) => request<{ ok: boolean }>(
    `/api/vision/watermarks/${sha}/suggestions`, { method: "DELETE" },
  ),
  listAssets: () => request<{ assets: AssetSummary[] }>("/api/vision/workspace"),
  listStoredAssets: () => request<{ assets: AssetSummary[] }>("/api/assets"),
  addToWorkspace: (source: VisionSource) => request<{ asset: AssetSummary }>(
    "sha256" in source ? "/api/vision/workspace" : "/api/studio/media/vision",
    { method: "POST", body: JSON.stringify(source) },
  ),
  checkMediaNsfw: (items: NsfwCheckItem[]) =>
    request<{ results: Record<string, NsfwVerdict> }>("/api/media/nsfw/check", {
      method: "POST",
      body: JSON.stringify({ items }),
    }),
  importImage: (image: Blob) => uploadImage<{ asset: AssetSummary }>("/api/assets/import", image),
  importToWorkspace: (image: Blob) => uploadImage<{ asset: AssetSummary }>("/api/vision/workspace", image),
  getAssetDetail: (sha: string) => request<AssetDetail>(`/api/assets/${sha}`),
  removeFromWorkspace: (sha: string) => request<{ ok: boolean }>(`/api/vision/workspace/${sha}`, { method: "DELETE" }),
  analyzeAsset: (
    sha: string,
    params: {
      threshold: number;
      colorCount: number;
      useSubjectMask: boolean;
      visionCompute?: string;
      paletteOnly?: boolean;
      force?: boolean;
    },
  ) =>
    request<AssetDetail>(`/api/vision/analyze/${sha}`, {
      method: "POST",
      body: JSON.stringify(params),
    }),
  translateTags: (tags: string[]) =>
    request<{ translations: Record<string, TagTranslationEntry> }>("/api/vision/tags/translate", {
      method: "POST",
      body: JSON.stringify({ tags }),
    }),
};
