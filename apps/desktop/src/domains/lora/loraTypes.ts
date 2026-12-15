import type {
  LoraProjectConfig,
  LoraProjectItemView,
  QuickTagGroup,
  TrainingPlanView,
} from "@comfy-workbench/protocol";

export type LoraPresetKind = "lora" | "locon";
export type LoraPredictionKind = "eps" | "vpred";
export type LoraSectionTab = "samples" | "audit" | "calibration" | "train";
export type LoraGalleryFilter = "all" | "active" | "masked" | "excluded" | "untagged";

export interface GroupBalanceSegment {
  readonly folder: string;
  readonly activeCount: number;
  readonly sharePct: number;
  readonly estimatedSteps: number;
  readonly color: string;
}

export const VRAM_TIER_PRESETS: readonly { label: string; mib: number }[] = [
  { label: "T4 · 16 GiB", mib: 15360 },
  { label: "L4 · 22.5 GiB", mib: 23040 },
  { label: "A100 · 40 GiB", mib: 40960 },
  { label: "A100 · 80 GiB", mib: 81920 },
];

export const DEFAULT_QUICK_TAG_GROUPS: readonly QuickTagGroup[] = [
  { name: "Lighting", tags: ["backlighting", "sunlight", "dappled_sunlight", "night", "sunset"] },
  { name: "Framing", tags: ["upper_body", "cowboy_shot", "full_body", "close-up", "from_above"] },
  { name: "Quality", tags: ["masterpiece", "best_quality", "absurdres", "highres"] },
];

const SEGMENT_COLORS: readonly string[] = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
];

export function computeGroupBalance(
  items: readonly LoraProjectItemView[],
  targetSteps: number,
): GroupBalanceSegment[] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const item of items) {
    if (item.excluded) continue;
    const key = item.groupFolder.trim() || "default";
    counts.set(key, (counts.get(key) ?? 0) + 1);
    total += 1;
  }
  if (total === 0) return [];
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([folder, activeCount], idx) => {
      const ratio = activeCount / total;
      return {
        folder,
        activeCount,
        sharePct: Math.round(ratio * 100),
        estimatedSteps: Math.round(targetSteps * ratio),
        color: SEGMENT_COLORS[idx % SEGMENT_COLORS.length] ?? "#3b82f6",
      };
    });
}

export function isVPredModelName(modelName: string): boolean {
  const low = modelName.toLowerCase();
  return low.includes("vpred") || low.includes("v-pred") || low.includes("v_pred");
}

export function resolveVPredFlags(
  predictionType: string,
  plan: TrainingPlanView | null,
): {
  readonly active: boolean;
  readonly vParameterization: boolean;
  readonly zeroTerminalSnr: boolean;
  readonly scaleVPredLossLikeNoisePred: boolean;
} {
  const isVpred = predictionType.toLowerCase() === "vpred";
  if (plan && plan.predictionType.toLowerCase() === "vpred") {
    return {
      active: true,
      vParameterization: plan.vParameterization,
      zeroTerminalSnr: plan.zeroTerminalSnr,
      scaleVPredLossLikeNoisePred: plan.scaleVPredLossLikeNoisePred,
    };
  }
  return {
    active: isVpred,
    vParameterization: isVpred,
    zeroTerminalSnr: isVpred,
    scaleVPredLossLikeNoisePred: isVpred,
  };
}

export function splitCaptionTags(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,\n\r]+/)) {
    const token = part.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(token);
    }
  }
  return out;
}

export function itemDisplayCaption(item: LoraProjectItemView): string {
  if (item.captionOverride && item.captionOverride.trim()) {
    return item.captionOverride.trim();
  }
  return item.effectiveTags.join(", ");
}

export function defaultProjectConfig(preset: LoraPresetKind): LoraProjectConfig {
  return {
    targetSteps: 1800,
    effectiveBatch: 4,
    networkDim: 32,
    networkAlpha: 16,
    ...(preset === "locon" ? { convDim: 16, convAlpha: 8 } : {}),
    unetLr: preset === "locon" ? 0.0002 : 0.0001,
    extraBlacklist: [],
    keepTags: [],
    quickTagGroups: [...DEFAULT_QUICK_TAG_GROUPS],
  };
}
