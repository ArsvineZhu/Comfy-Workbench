import type {
  AssetSummary,
  AssetTagScore,
  AssetUserTag,
  MediaPolicyMode,
  SafetyLevel,
  SafetySource,
  SafetyView,
  WatermarkRect,
} from "@comfy-workbench/protocol";
import type { Translate } from "../../infra/i18n";
import { canonicalTagName, splitCommaTags } from "../../infra/tagSyntax";
import { evaluateFailClosedShield, formatBinaryBytes } from "../../ui";

export type SubjectPreviewMode = "original" | "cutout" | "overlay" | "mask" | "watermarks";
export type VisionResultTab = "tags" | "colors" | "watermarks";
export type VisionTargetMode = "auto" | "local" | "cloud";
export type VisionUnloadTarget = "all" | "pixai" | "u2net" | "watermark";

export interface VisionAnalysisOpts {
  readonly maskThreshold: number;
  readonly tagThreshold: number;
  readonly hideMeta: boolean;
  readonly colorCount: number;
  readonly useSubjectMask: boolean;
  readonly wmConfidence: number;
  readonly preferGpu: boolean;
  readonly force: boolean;
  readonly targetMode: VisionTargetMode;
  readonly lastProvider: string;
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
];

export const ORIGIN_FILTERS: readonly string[] = [
  "all",
  "imported",
  "uploaded",
  "generated",
  "vision",
];

export const SAFETY_LEVEL_OPTIONS: readonly SafetyLevel[] = ["safe", "questionable", "explicit"];

export function shortSha(sha256: string, length = 10): string {
  return sha256.slice(0, Math.max(6, length));
}

export function shouldOccludeAsset(
  safety: SafetyView | undefined,
  policy: MediaPolicyMode,
  revealed: boolean,
): boolean {
  return !revealed && evaluateFailClosedShield(safety, policy).requiresShield;
}

export function safetyBadgeVariant(level: SafetyLevel): "green" | "amber" | "red" | "outline" {
  if (level === "safe") return "green";
  if (level === "questionable") return "amber";
  if (level === "explicit") return "red";
  return "outline";
}

const SAFETY_LEVEL_KEY: Record<SafetyLevel, Parameters<Translate>[0]> = {
  safe: "vision.safetyLevel.safe",
  questionable: "vision.safetyLevel.questionable",
  explicit: "vision.safetyLevel.explicit",
  unknown: "vision.safetyLevel.unknown",
};

const SAFETY_SOURCE_KEY: Record<SafetySource, Parameters<Translate>[0]> = {
  manual: "vision.safetySource.manual",
  pixai: "vision.safetySource.pixai",
  fast: "vision.safetySource.fast",
  none: "vision.safetySource.none",
};

export function formatSafetyLabel(level: SafetyLevel, t: Translate): string {
  return t(SAFETY_LEVEL_KEY[level] ?? "vision.safetyLevel.unknown");
}

export function formatSafetySource(source: SafetySource, t: Translate): string {
  return t(SAFETY_SOURCE_KEY[source] ?? "vision.safetySource.none");
}

function clampUnit(val: number): number {
  if (!Number.isFinite(val)) return 0;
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
  if (inter <= 0) return 0;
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
    if (score < minConfidence) return false;
    return !confirmed.some((existing) => rectIou(existing, cand) >= 0.45);
  });
}

export interface WatermarkDraftState {
  readonly sha: string;
  readonly regions: WatermarkRect[] | null;
  readonly history: WatermarkRect[][];
  readonly dismissed: boolean;
}

export const emptyWmDraft = (sha: string): WatermarkDraftState => ({
  sha,
  regions: null,
  history: [],
  dismissed: false,
});

export function commitWmDraft(
  draft: WatermarkDraftState,
  confirmed: readonly WatermarkRect[],
  next: WatermarkRect[],
): WatermarkDraftState {
  return {
    sha: draft.sha,
    regions: next,
    history: [...draft.history, draft.regions ?? [...confirmed]],
    dismissed: draft.dismissed,
  };
}

export function undoWmDraft(draft: WatermarkDraftState): WatermarkDraftState {
  const prev = draft.history[draft.history.length - 1];
  if (!prev) return draft;
  return {
    sha: draft.sha,
    regions: prev,
    history: draft.history.slice(0, -1),
    dismissed: draft.dismissed,
  };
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
    if (!norm) continue;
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
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const dict = zhLookup[key] ?? zhLookup[auto.tag];
    const uState = userStateByTag.get(key) ?? "none";
    rows.push({
      tag: auto.tag,
      category: auto.category || "general",
      score: auto.score,
      userState: uState,
      effective:
        uState === "removed" ? false : effectiveSet.size > 0 ? effectiveSet.has(key) : true,
      zh: dict?.zh,
      redacted: Boolean(dict?.redacted),
    });
  }

  for (const ut of userTags) {
    const raw = ut.tag.trim();
    const key = raw.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const dict = zhLookup[key] ?? zhLookup[raw];
    const uState = userStateByTag.get(key) ?? "added";
    rows.push({
      tag: raw,
      category: "general",
      score: 1,
      userState: uState,
      effective: uState !== "removed",
      zh: dict?.zh,
      redacted: Boolean(dict?.redacted),
    });
  }

  for (const eff of effectiveTags) {
    const raw = eff.trim();
    const key = raw.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const uState = userStateByTag.get(key) ?? "none";
    if (uState === "removed") continue;
    const dict = zhLookup[key] ?? zhLookup[raw];
    rows.push({
      tag: raw,
      category: "general",
      score: 1,
      userState: uState,
      effective: true,
      zh: dict?.zh,
      redacted: Boolean(dict?.redacted),
    });
  }

  return rows.sort((a, b) => {
    if (a.userState === "added" && b.userState !== "added") return -1;
    if (b.userState === "added" && a.userState !== "added") return 1;
    return b.score - a.score || a.tag.localeCompare(b.tag);
  });
}

export function splitTagList(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of splitCommaTags(raw)) {
    const cleaned = canonicalTagName(piece).replace(/\s+/g, "_");
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(cleaned);
    }
  }
  return out;
}

export function parseRelativeLuminance(hex: string): number {
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length !== 6) return 0.5;
  const r = Number.parseInt(cleaned.slice(0, 2), 16) / 255;
  const g = Number.parseInt(cleaned.slice(2, 4), 16) / 255;
  const b = Number.parseInt(cleaned.slice(4, 6), 16) / 255;
  if ([r, g, b].some(Number.isNaN)) return 0.5;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function summarizeAssetDimensions(summary: AssetSummary | undefined): string {
  if (!summary) return "";
  return `${summary.width}×${summary.height} · ${formatBinaryBytes(summary.sizeBytes)}`;
}
