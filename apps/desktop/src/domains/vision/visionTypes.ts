import type {
  AssetSummary,
  AssetTagScore,
  AssetUserTag,
  MediaPolicyMode,
  ProposalInterceptResult,
  SafetyLevel,
  SafetySource,
  SafetyView,
  WatermarkRect,
} from "@comfy-workbench/protocol";
import { isWorkbenchError } from "../../infra/ipc";

export type SubjectPreviewMode = "original" | "overlay" | "cutout" | "mask";
export type VisionTargetMode = "auto" | "local" | "cloud";
export type VisionUnloadTarget = "all" | "pixai" | "u2net" | "watermark";

export interface VisionToast {
  readonly id: number;
  readonly message: string;
  readonly tone: "default" | "error";
  readonly traceId?: string;
}

export interface HydratedVisionTag {
  readonly tag: string;
  readonly category: string;
  readonly score: number;
  readonly userState: "none" | "added" | "removed";
  readonly effective: boolean;
  readonly zh?: string;
  readonly redacted: boolean;
}

export const TAG_CATEGORY_ORDER: readonly string[] = [
  "character",
  "copyright",
  "artist",
  "style",
  "general",
  "meta",
  "rating",
  "user",
];

export const ORIGIN_FILTERS: readonly string[] = [
  "all",
  "imported",
  "uploaded",
  "generated",
  "vision",
];

export const SAFETY_LEVEL_OPTIONS: readonly SafetyLevel[] = [
  "safe",
  "questionable",
  "explicit",
  "unknown",
];

export const POLICY_MODE_OPTIONS: readonly MediaPolicyMode[] = [
  "blur",
  "hide",
  "show",
];

export function tx(locale: string, zh: string, en: string): string {
  return locale.toLowerCase().startsWith("zh") ? zh : en;
}

export function isProposalIntercept(value: unknown): value is ProposalInterceptResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return "proposal" in record && !("sha256" in record) && !("summary" in record);
}

export function formatVisionError(err: unknown): { message: string; traceId?: string } {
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

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  const kib = 1024;
  if (bytes >= gib) {
    return `${(bytes / gib).toFixed(2)} GiB`;
  }
  if (bytes >= mib) {
    return `${(bytes / mib).toFixed(1)} MiB`;
  }
  if (bytes >= kib) {
    return `${Math.round(bytes / kib)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}

export function shortSha(sha256: string, length = 10): string {
  return sha256.slice(0, Math.max(6, length));
}

export function shouldOccludeAsset(
  safety: SafetyView | undefined,
  policy: MediaPolicyMode,
  revealed: boolean,
): boolean {
  if (policy === "show" || revealed) {
    return false;
  }
  if (!safety) {
    return true;
  }
  if (safety.blurred) {
    return true;
  }
  return safety.level === "unknown" || safety.level === "explicit" || safety.level === "questionable";
}

export function safetyBadgeVariant(level: SafetyLevel): "green" | "amber" | "red" | "outline" {
  if (level === "safe") {
    return "green";
  }
  if (level === "questionable") {
    return "amber";
  }
  if (level === "explicit") {
    return "red";
  }
  return "outline";
}

export function formatSafetyLabel(level: SafetyLevel, locale: string): string {
  switch (level) {
    case "safe":
      return tx(locale, "安全", "Safe");
    case "questionable":
      return tx(locale, "暗示", "Questionable");
    case "explicit":
      return tx(locale, "敏感", "Explicit");
    default:
      return tx(locale, "未核验 (默认遮挡)", "Unverified (Fail-Closed)");
  }
}

export function formatSafetySource(source: SafetySource, locale: string): string {
  switch (source) {
    case "manual":
      return tx(locale, "手动覆盖", "Manual");
    case "pixai":
      return tx(locale, "PixAI 精扫", "PixAI ONNX");
    case "fast":
      return tx(locale, "快速像素筛查", "Fast Screen");
    default:
      return tx(locale, "待扫描", "Pending");
  }
}

function clampUnit(val: number): number {
  if (!Number.isFinite(val)) {
    return 0;
  }
  return Math.min(1, Math.max(0, Number(val.toFixed(4))));
}

export function normalizeWatermarkRect(rect: WatermarkRect): WatermarkRect {
  const x = clampUnit(rect.x);
  const y = clampUnit(rect.y);
  const w = clampUnit(Math.min(1 - x, rect.w));
  const h = clampUnit(Math.min(1 - y, rect.h));
  return {
    x,
    y,
    w,
    h,
    ...(rect.confidence !== undefined ? { confidence: rect.confidence } : {}),
    ...(rect.label ? { label: rect.label } : {}),
  };
}

function rectIou(a: WatermarkRect, b: WatermarkRect): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, right - left);
  const ih = Math.max(0, bottom - top);
  const inter = iw * ih;
  if (inter <= 0) {
    return 0;
  }
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export function filterUncoveredCandidates(
  confirmed: readonly WatermarkRect[],
  candidates: readonly WatermarkRect[],
  minConfidence: number,
): WatermarkRect[] {
  return candidates.filter((cand) => {
    const score = cand.confidence ?? 1;
    if (score < minConfidence) {
      return false;
    }
    return !confirmed.some((existing) => rectIou(existing, cand) >= 0.45);
  });
}

export function mergeHydratedTags(
  autoTags: readonly AssetTagScore[],
  userTags: readonly AssetUserTag[],
  effectiveTags: readonly string[],
  zhLookup: Readonly<Record<string, { zh?: string; redacted?: boolean }>>,
): HydratedVisionTag[] {
  const effectiveSet = new Set(effectiveTags.map((item) => item.toLowerCase()));
  const userStateByTag = new Map<string, "added" | "removed">();
  for (const ut of userTags) {
    const norm = ut.tag.trim().toLowerCase();
    if (!norm) {
      continue;
    }
    const loweredState = ut.state.toLowerCase();
    if (loweredState === "remove" || loweredState === "removed" || loweredState === "suppressed") {
      userStateByTag.set(norm, "removed");
    } else {
      userStateByTag.set(norm, "added");
    }
  }

  const seen = new Set<string>();
  const rows: HydratedVisionTag[] = [];

  for (const auto of autoTags) {
    const key = auto.tag.trim().toLowerCase();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const dict = zhLookup[key] ?? zhLookup[auto.tag];
    const uState = userStateByTag.get(key) ?? "none";
    rows.push({
      tag: auto.tag,
      category: auto.category || "general",
      score: auto.score,
      userState: uState,
      effective: uState === "removed" ? false : effectiveSet.size > 0 ? effectiveSet.has(key) : true,
      zh: dict?.zh,
      redacted: Boolean(dict?.redacted),
    });
  }

  for (const ut of userTags) {
    const raw = ut.tag.trim();
    const key = raw.toLowerCase();
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const dict = zhLookup[key] ?? zhLookup[raw];
    const uState = userStateByTag.get(key) ?? "added";
    rows.push({
      tag: raw,
      category: "user",
      score: 1,
      userState: uState,
      effective: uState !== "removed",
      zh: dict?.zh,
      redacted: Boolean(dict?.redacted),
    });
  }

  return rows.sort((a, b) => {
    if (a.userState === "added" && b.userState !== "added") {
      return -1;
    }
    if (b.userState === "added" && a.userState !== "added") {
      return 1;
    }
    return b.score - a.score || a.tag.localeCompare(b.tag);
  });
}

export function splitTagList(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(/[,\n\r]+/)) {
    const cleaned = piece.trim().replace(/\s+/g, "_");
    if (!cleaned) {
      continue;
    }
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(cleaned);
    }
  }
  return out;
}

export async function fileToBase64Payload(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });
}

export function parseRelativeLuminance(hex: string): number {
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length !== 6) {
    return 0.5;
  }
  const r = Number.parseInt(cleaned.slice(0, 2), 16) / 255;
  const g = Number.parseInt(cleaned.slice(2, 4), 16) / 255;
  const b = Number.parseInt(cleaned.slice(4, 6), 16) / 255;
  if ([r, g, b].some(Number.isNaN)) {
    return 0.5;
  }
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function summarizeAssetDimensions(summary: AssetSummary | undefined): string {
  if (!summary) {
    return "";
  }
  return `${summary.width}×${summary.height} · ${formatByteSize(summary.sizeBytes)}`;
}
