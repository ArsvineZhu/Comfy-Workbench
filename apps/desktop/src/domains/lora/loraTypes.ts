import type {
  LoraProjectConfig,
  LoraProjectItemView,
  ProposalInterceptResult,
  QuickTagGroup,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { isWorkbenchError } from "../../infra/ipc";

export type LoraPresetKind = "lora" | "locon";
export type LoraPredictionKind = "eps" | "vpred";
export type LoraSectionTab = "samples" | "audit" | "calibration" | "train";
export type LoraGalleryFilter = "all" | "active" | "masked" | "excluded" | "untagged";

export interface LoraToast {
  readonly id: number;
  readonly message: string;
  readonly tone: "default" | "error";
  readonly traceId?: string;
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

export function tx(locale: string, zh: string, en: string): string {
  return locale.toLowerCase().startsWith("zh") ? zh : en;
}

export function isProposalIntercept(value: unknown): value is ProposalInterceptResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return "proposal" in rec && !("summary" in rec) && !("projectName" in rec);
}

export function formatLoraError(err: unknown): { message: string; traceId?: string } {
  if (isWorkbenchError(err)) {
    const base = err.api.message?.trim() || err.api.code;
    const hint = err.api.suggestion ? ` (${err.api.suggestion})` : "";
    return { message: `${base}${hint}`, traceId: err.api.traceId };
  }
  if (err instanceof Error) {
    return { message: err.message };
  }
  return { message: String(err) };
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

export async function blobToBase64(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = typeof reader.result === "string" ? reader.result : "";
      const idx = str.indexOf(",");
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}
