import type {
  AssetDetail as ProtocolAssetDetail,
  AssetPalette,
  AssetTag as ProtocolAssetTag,
  ComputeReceipt,
  SignedAssetSummary,
  TagGroupId,
  VisionAnalysisResult,
  VisionComputeMode,
  WatermarkCandidateDto,
  WatermarkRegionRect,
} from "@comfy-workbench/protocol";
import type { NsfwCheckItem, NsfwVerdict } from "@/lib/nsfw";
import { lookupDictionaryTags } from "@/lib/dictionary";
import { toCanonicalTagKey } from "@/lib/tagNormalize";
import { workbenchApi } from "./http";

export type {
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

export interface TagTranslationEntry {
  chinese: string;
  isNsfw: boolean;
  group?: TagGroupId;
}

function pickPalette(palettes: AssetPalette[]): AssetPalette | null {
  return palettes.find((p) => p.isSubject) ?? palettes[0] ?? null;
}

async function hydrateAssetDetail(detail: ProtocolAssetDetail): Promise<AssetDetail> {
  const tagNames = detail.tags.map((item) => item.tag);
  const infoMap = tagNames.length > 0 ? await lookupDictionaryTags(tagNames) : null;

  const asset: SignedAssetSummary = {
    ...detail.summary,
    imageUrl: detail.mediaUrl,
    thumbUrl: detail.thumbUrl,
    maskUrl: detail.maskUrl,
  };

  return {
    asset,
    tags: detail.tags.map((t) => {
      const info = infoMap?.get(toCanonicalTagKey(t.tag));
      return {
        ...t,
        chinese: info?.chinese ?? "",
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
  const detail = await workbenchApi.assets.getAsset(sha);
  const hydrated = await hydrateAssetDetail(detail);
  return {
    ...hydrated,
    palette: pickPalette(result.palettes) ?? hydrated.palette,
    compute: result.compute,
  };
}

export async function fetchAssetDetail(sha: string): Promise<AssetDetail> {
  return hydrateAssetDetail(await workbenchApi.assets.getAsset(sha));
}

export async function addToVisionWorkspace(source: VisionSource): Promise<SignedAssetSummary> {
  if ("sha256" in source) {
    return workbenchApi.vision.addToWorkspace(source.sha256);
  }
  return (await workbenchApi.studioMedia.addToVision(source)).asset;
}

export async function checkMediaNsfw(
  items: NsfwCheckItem[],
): Promise<{ results: Record<string, NsfwVerdict> }> {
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
}

export async function analyzeVisionAsset(
  sha: string,
  params: {
    threshold: number;
    colorCount: number;
    useSubjectMask: boolean;
    visionCompute?: VisionComputeMode;
    paletteOnly?: boolean;
  },
): Promise<AssetDetail> {
  if (params.paletteOnly) {
    const palette = await workbenchApi.vision.recomputePalette({
      sha256: sha,
      useSubjectMask: params.useSubjectMask,
      threshold: params.threshold,
      colorCount: params.colorCount,
    });
    const detail = await fetchAssetDetail(sha);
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
    computeMode: params.visionCompute ?? "auto",
    rawThreshold: params.threshold,
    colorCount: params.colorCount,
  });
  return hydrateAnalysisResult(sha, result);
}
