import type { ComputeInstanceView, JobStatus, JobView, StageTier } from "@comfy-workbench/protocol";
import type { Translate } from "../../infra/i18n";

export type ComputeSectionTab = "overview" | "colab" | "models";

export const COLAB_GPU_OPTIONS: readonly string[] = ["L4", "A100", "T4", "V100"];

export const STAGE_TIER_ORDER: readonly StageTier[] = [
  "required",
  "styleLora",
  "characterLora",
  "optionalExtra",
];

export const FRIENDLY_MODEL_TITLES: Readonly<Record<string, string>> = {
  wai: "WAI Illustrious v1.70",
  noobai_vpred_10: "NoobAI-XL V-Pred 1.0",
  noobai_eps_11: "NoobAI-XL EPS 1.1",
  noob_tile_fp16: "Noob Tile ControlNet FP16",
  si_illustrious: "Si Illustrious v1",
  cunnystyle: "Cunnystyle V9.2",
  anime_seg_isnet: "Anime Seg ISNet",
  realesrgan_x2: "RealESRGAN x2+",
  face_yolov8m: "Face YOLOv8m",
};

export function formatVramRatio(usedMib?: number, totalMib?: number): string {
  if (!totalMib || totalMib <= 0) return "";
  const used = Math.max(0, usedMib ?? 0);
  const pct = Math.min(100, Math.round((used / totalMib) * 100));
  return `${(used / 1024).toFixed(1)} / ${(totalMib / 1024).toFixed(1)} GiB (${pct}%)`;
}

export function vramPercent(usedMib?: number, totalMib?: number): number {
  if (!totalMib || totalMib <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round(((usedMib ?? 0) / totalMib) * 100)));
}

export function isTerminalJobStatus(status: JobStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

export function isRiskProtectedApprovalJob(job: JobView | null): boolean {
  return job !== null && job.status === "awaitingApproval";
}

export function formatTierLabel(tier: StageTier, t: Translate): string {
  switch (tier) {
    case "required":
      return t("compute.stageProfile.requiredBadge");
    case "styleLora":
      return t("compute.stageProfile.groupStyleLora");
    case "characterLora":
      return t("compute.stageProfile.groupCharacterLora");
    case "optionalExtra":
      return t("compute.stageProfile.groupOptionalExtra");
  }
}

export function tierBadgeVariant(tier: StageTier): "blue" | "green" | "amber" | "outline" {
  switch (tier) {
    case "required":
      return "blue";
    case "styleLora":
      return "green";
    case "characterLora":
      return "amber";
    case "optionalExtra":
      return "outline";
  }
}

export function resolveLocalInstance(
  instances: readonly ComputeInstanceView[],
  fallbackTitle: string,
): ComputeInstanceView {
  const existing = instances.find((inst) => inst.kind === "local" || inst.id === "local");
  if (existing) return existing;
  return {
    id: "local",
    kind: "local",
    name: fallbackTitle,
    baseUrl: "http://127.0.0.1:8188",
    active: false,
    online: false,
  };
}

export function splitArgsList(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}
