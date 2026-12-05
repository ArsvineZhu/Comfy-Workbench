import type { NsfwCheckItem, NsfwVerdict } from "@/lib/nsfw";
import { request } from "./http";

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
  listAssets: () => request<{ assets: AssetSummary[] }>("/api/assets"),
  checkMediaNsfw: (items: NsfwCheckItem[]) =>
    request<{ results: Record<string, NsfwVerdict> }>("/api/media/nsfw/check", {
      method: "POST",
      body: JSON.stringify({ items }),
    }),
  importAssetBase64: (imageBase64: string, filename = "clipboard.png") =>
    request<{ asset: AssetSummary }>("/api/assets/import", {
      method: "POST",
      body: JSON.stringify({ imageBase64, filename }),
    }),
  getAssetDetail: (sha: string) => request<AssetDetail>(`/api/assets/${sha}`),
  deleteAsset: (sha: string) => request<{ ok: boolean }>(`/api/assets/${sha}`, { method: "DELETE" }),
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
