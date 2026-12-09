import type {
  AssetDetail as ProtocolAssetDetail,
  AssetPalette,
  AssetTag as ProtocolAssetTag,
  ComputeReceipt,
  SignedAssetSummary,
  VisionAnalysisResult,
  WatermarkCandidateDto,
  WatermarkRegionRect,
  WatermarksResponse,
} from "@comfy-workbench/protocol";
import type { NsfwCheckItem, NsfwVerdict } from "@/lib/nsfw";
import { workbenchApi } from "./http";

export type {
  SignedAssetSummary,
  SignedAssetSummary as AssetSummary,
  WatermarkCandidateDto as WatermarkCandidate,
  WatermarkRegionRect as ImageRegion,
};

export type VisionSource =
  | { sha256: string }
  | { scope: "input" | "output"; path: string; instance?: string };

export interface AssetTag extends ProtocolAssetTag {
  chinese: string;
  isNsfw: boolean;
}

export interface AssetDetail {
  asset: SignedAssetSummary;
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

function pickPalette(palettes: AssetPalette[]): AssetPalette | null {
  return palettes.find((p) => p.isSubject) ?? palettes[0] ?? null;
}

async function hydrateAssetDetail(
  detail: ProtocolAssetDetail,
  maskUrl?: string,
): Promise<AssetDetail> {
  const tagNames = detail.tags.map((item) => item.tag);
  const lookup = tagNames.length > 0 ? await workbenchApi.dictionary.lookup(tagNames) : null;
  const infoMap = new Map(lookup?.items.map((item) => [item.query, item]) ?? []);

  const asset: SignedAssetSummary = {
    ...detail.summary,
    imageUrl: detail.mediaUrl,
    thumbUrl: detail.thumbUrl,
    maskUrl,
  };

  return {
    asset,
    tags: detail.tags.map((t) => {
      const info = infoMap.get(t.tag);
      return {
        ...t,
        chinese: info?.zh ?? "",
        isNsfw: Boolean(info?.isNsfw),
      };
    }),
    palette: pickPalette(detail.palettes),
  };
}

async function hydrateAnalysisResult(
  sha: string,
  result: VisionAnalysisResult,
): Promise<AssetDetail> {
  const [detail, signed] = await Promise.all([
    workbenchApi.assets.getAsset(sha),
    workbenchApi.assets.getSignedUrls(sha),
  ]);
  const hydrated = await hydrateAssetDetail(detail, signed.maskUrl);
  return {
    ...hydrated,
    palette: pickPalette(result.palettes) ?? hydrated.palette,
    compute: result.compute,
  };
}

export const visionApi = {
  getCharacterColors: (sha: string) => workbenchApi.vision.getCharacterColors(sha),

  extractCharacterColors: (sha: string, reuseCached = false) =>
    workbenchApi.vision.extractCharacterColors(sha, reuseCached),

  getWatermarkRegions: (sha: string): Promise<WatermarksResponse> =>
    workbenchApi.vision.getWatermarks(sha),

  saveWatermarkRegions: async (sha: string, maskRects: WatermarkRegionRect[]) => {
    const saved = await workbenchApi.vision.saveWatermarkRegions(sha, maskRects);
    return { maskRects: saved };
  },

  detectWatermarks: (sha: string) => workbenchApi.vision.detectWatermarks(sha),

  dismissWatermarkSuggestions: (sha: string) =>
    workbenchApi.vision.dismissWatermarkSuggestions(sha),

  listAssets: async (): Promise<{ assets: SignedAssetSummary[] }> => ({
    assets: await workbenchApi.vision.listWorkspace(),
  }),

  listStoredAssets: async (): Promise<{ assets: SignedAssetSummary[] }> => ({
    assets: await workbenchApi.assets.listAssets(500),
  }),

  addToWorkspace: async (source: VisionSource): Promise<{ asset: SignedAssetSummary }> => {
    if ("sha256" in source) {
      return { asset: await workbenchApi.vision.addToWorkspace(source.sha256) };
    }
    return workbenchApi.studioMedia.addToVision(source);
  },

  checkMediaNsfw: async (items: NsfwCheckItem[]): Promise<{ results: Record<string, NsfwVerdict> }> => {
    const shas = Array.from(
      new Set(items.map((item) => item.sha256?.toLowerCase()).filter((s): s is string => Boolean(s))),
    );
    const res = shas.length > 0 ? await workbenchApi.vision.checkNsfw(shas) : { results: {} };
    const normalized: Record<string, NsfwVerdict> = {};
    for (const item of items) {
      const sha = item.sha256?.toLowerCase();
      if (!sha) continue;
      const verdict = res.results[sha];
      if (verdict) {
        normalized[item.id] = verdict;
      }
    }
    return { results: normalized };
  },

  importImage: async (image: Blob): Promise<{ asset: SignedAssetSummary }> => ({
    asset: await workbenchApi.assets.importAsset(image),
  }),

  importToWorkspace: async (image: Blob): Promise<{ asset: SignedAssetSummary }> => ({
    asset: await workbenchApi.vision.importToWorkspace(image),
  }),

  getAssetDetail: async (sha: string): Promise<AssetDetail> => {
    const [detail, signed] = await Promise.all([
      workbenchApi.assets.getAsset(sha),
      workbenchApi.assets.getSignedUrls(sha),
    ]);
    return hydrateAssetDetail(detail, signed.maskUrl);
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
        palette,
        compute: { backend: "local" },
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
    return hydrateAnalysisResult(sha, result);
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
