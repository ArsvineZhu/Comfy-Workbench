import type { SignedAssetSummary } from "@comfy-workbench/client";
import type {
  AssetDetail as ProtocolAssetDetail,
  AssetNsfwVerdict,
  AssetPalette as ProtocolAssetPalette,
  JsonValue,
  VisionAnalysisResult,
} from "@comfy-workbench/protocol";
import type { NsfwCheckItem, NsfwVerdict } from "@/lib/nsfw";
import { request, workbenchApi } from "./http";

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

const VALID_GROUPS = new Set<TagGroupId>([
  "nsfw",
  "subject",
  "appearance",
  "wardrobe",
  "pose",
  "composition",
  "scene",
  "other",
]);

function adaptNsfw(verdict?: AssetNsfwVerdict | null): NsfwVerdict | null {
  if (!verdict) return null;
  return {
    isNsfw: verdict.isNsfw,
    level: verdict.level === "explicit" || verdict.level === "questionable" ? verdict.level : "safe",
    score: verdict.score,
    source: verdict.source,
  };
}

function adaptSignedSummary(item: SignedAssetSummary): AssetSummary {
  return {
    sha256: item.sha256,
    sourcePath: item.sha256,
    width: item.width,
    height: item.height,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    imageUrl: item.imageUrl ?? "",
    thumbUrl: item.thumbUrl,
    maskUrl: item.maskUrl ?? null,
    nsfw: adaptNsfw(item.nsfw),
  };
}

function pickPalette(palettes: ProtocolAssetPalette[]): AssetPalette | null {
  const chosen = palettes.find((p) => p.isSubject) ?? palettes[0];
  if (!chosen) return null;
  return {
    isSubject: chosen.isSubject,
    coverage: chosen.coverage,
    averageHex: chosen.averageHex,
    selectedAverageHex: chosen.selectedAverageHex,
    swatches: chosen.swatches,
  };
}

async function adaptAssetDetail(detail: ProtocolAssetDetail, maskUrl: string | null = null): Promise<AssetDetail> {
  const rawTags = detail.tags;
  const tagNames = rawTags.map((item) => item.tag);
  const lookup = tagNames.length
    ? await workbenchApi.dictionary.lookup(tagNames).catch(() => null)
    : null;
  const infoMap = new Map(lookup?.items.map((item) => [item.query, item]) ?? []);

  return {
    asset: {
      sha256: detail.summary.sha256,
      sourcePath: detail.summary.sha256,
      width: detail.summary.width,
      height: detail.summary.height,
      mimeType: detail.summary.mimeType,
      sizeBytes: detail.summary.sizeBytes,
      createdAt: detail.summary.createdAt,
      updatedAt: detail.summary.updatedAt,
      imageUrl: detail.mediaUrl ?? "",
      thumbUrl: detail.thumbUrl,
      maskUrl,
      nsfw: adaptNsfw(detail.summary.nsfw),
    },
    tags: rawTags.map((t) => {
      const info = infoMap.get(t.tag);
      return {
        category: t.category,
        tag: t.tag,
        score: t.score,
        chinese: info?.zh ?? "",
        isNsfw: Boolean(info?.isNsfw),
      };
    }),
    palette: pickPalette(detail.palettes),
  };
}

async function adaptAnalysisResult(
  sha: string,
  result: VisionAnalysisResult,
): Promise<AssetDetail> {
  const [detail, signed] = await Promise.all([
    workbenchApi.assets.getAsset(sha),
    workbenchApi.assets.getSignedUrls(sha).catch(() => null),
  ]);
  const adapted = await adaptAssetDetail(detail, signed?.maskUrl ?? null);
  return {
    ...adapted,
    palette: pickPalette(result.palettes) ?? adapted.palette,
    compute: {
      backend: result.usedCloud ? "cloud" : "local",
      session: null,
      fallbackReason: null,
    },
  };
}

export const visionApi = {
  getCharacterColors: (sha: string) => workbenchApi.vision.getCharacterColors(sha),

  extractCharacterColors: (sha: string, reuseCached = false) =>
    workbenchApi.vision.extractCharacterColors(sha, reuseCached),

  getWatermarkRegions: (sha: string): Promise<WatermarkState> =>
    workbenchApi.vision.getWatermarks(sha),

  saveWatermarkRegions: async (sha: string, maskRects: ImageRegion[]) => {
    const saved = await workbenchApi.vision.saveWatermarkRegions(sha, maskRects);
    return { maskRects: saved };
  },

  detectWatermarks: (sha: string) => workbenchApi.vision.detectWatermarks(sha),

  dismissWatermarkSuggestions: (sha: string) =>
    workbenchApi.vision.dismissWatermarkSuggestions(sha),

  listAssets: async (): Promise<{ assets: AssetSummary[] }> => {
    const items = await workbenchApi.vision.listWorkspace();
    return { assets: items.map(adaptSignedSummary) };
  },

  listStoredAssets: async (): Promise<{ assets: AssetSummary[] }> => {
    const items = await workbenchApi.assets.listAssets(500);
    return { assets: items.map(adaptSignedSummary) };
  },

  addToWorkspace: async (source: VisionSource): Promise<{ asset: AssetSummary }> => {
    if ("sha256" in source) {
      const added = await workbenchApi.vision.addToWorkspace(source.sha256);
      return { asset: adaptSignedSummary(added) };
    }
    const res = await request<{ asset: SignedAssetSummary }>("/api/studio/media/vision", {
      method: "POST",
      body: JSON.stringify(source),
    });
    return { asset: adaptSignedSummary(res.asset) };
  },

  checkMediaNsfw: async (items: NsfwCheckItem[]): Promise<{ results: Record<string, NsfwVerdict> }> => {
    const shas = Array.from(new Set(items.map((item) => item.sha256).filter((s): s is string => Boolean(s))));
    const res = await workbenchApi.vision.checkNsfw({
      shas,
      items: items as unknown as JsonValue[],
    });
    const normalized: Record<string, NsfwVerdict> = {};
    for (const [key, val] of Object.entries(res.results)) {
      const verdict = adaptNsfw(val);
      if (verdict) normalized[key] = verdict;
    }
    for (const item of items) {
      if (normalized[item.id]) continue;
      const bySha = item.sha256 ? adaptNsfw(res.results[item.sha256]) : null;
      if (bySha) {
        normalized[item.id] = bySha;
      } else if (item.sha256 && res.enqueuedJobId) {
        normalized[item.id] = { isNsfw: false, level: "safe", score: 0, source: "unavailable" };
      }
    }
    return { results: normalized };
  },

  importImage: async (image: Blob): Promise<{ asset: AssetSummary }> => {
    const imported = await workbenchApi.assets.importAsset(image);
    return { asset: adaptSignedSummary(imported) };
  },

  importToWorkspace: async (image: Blob): Promise<{ asset: AssetSummary }> => {
    const imported = await workbenchApi.vision.importToWorkspace(image);
    return { asset: adaptSignedSummary(imported) };
  },

  getAssetDetail: async (sha: string): Promise<AssetDetail> => {
    const [detail, signed] = await Promise.all([
      workbenchApi.assets.getAsset(sha),
      workbenchApi.assets.getSignedUrls(sha).catch(() => null),
    ]);
    return adaptAssetDetail(detail, signed?.maskUrl ?? null);
  },

  removeFromWorkspace: (sha: string) => workbenchApi.vision.removeFromWorkspace(sha),

  analyzeAsset: async (
    sha: string,
    params: {
      threshold: number;
      colorCount: number;
      useSubjectMask: boolean;
      visionCompute?: string;
      paletteOnly?: boolean;
      force?: boolean;
    },
  ): Promise<AssetDetail> => {
    if (params.paletteOnly) {
      const palette = await workbenchApi.vision.recomputePalette({
        sha256: sha,
        useSubjectMask: params.useSubjectMask,
        threshold: params.threshold,
        colorCount: params.colorCount,
      });
      const detail = await visionApi.getAssetDetail(sha);
      return {
        ...detail,
        palette: {
          isSubject: palette.isSubject,
          coverage: palette.coverage,
          averageHex: palette.averageHex,
          selectedAverageHex: palette.selectedAverageHex,
          swatches: palette.swatches,
        },
        compute: { backend: "local", session: null, fallbackReason: null },
      };
    }
    const result = await workbenchApi.vision.analyze({
      sha256: sha,
      tag: true,
      palette: true,
      characterColors: false,
      watermarks: false,
      useSubjectMask: params.useSubjectMask,
      preferCloud: params.visionCompute === "cloud",
      rawThreshold: params.threshold,
      colorCount: params.colorCount,
    });
    return adaptAnalysisResult(sha, result);
  },

  translateTags: async (
    tags: string[],
  ): Promise<{ translations: Record<string, TagTranslationEntry> }> => {
    const res = await workbenchApi.dictionary.lookup(tags);
    const translations: Record<string, TagTranslationEntry> = {};
    for (const item of res.items) {
      const group = VALID_GROUPS.has(item.group as TagGroupId)
        ? (item.group as TagGroupId)
        : "other";
      translations[item.query] = {
        chinese: item.zh,
        isNsfw: item.isNsfw,
        group,
      };
    }
    return { translations };
  },
};
