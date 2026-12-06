import { defaultTranslate, type MessageKey, type Translate } from "@/i18n/catalog";
import type { LintRule, LintRulesDocument } from "@/studio/contracts/intelligence";
import type { ResolvedTokenEntry } from "./inheritance";
import { normalizeTokenKey } from "./raw";

export interface PromptDiagnosticItem {
  id: string;
  kind: "conflict" | "duplicate" | "cross-polarity" | "unknown-tag" | "syntax";
  severity: "info" | "warning" | "error";
  message: string;
  ruleId?: string;
  tags: string[];
  tokenIds: string[];
  suggestions?: string[];
}

const BUILTIN_RULE_COPY = new Map<string, [MessageKey, MessageKey]>([
  ["framing-shot", ["studio.framingRule", "studio.framingRuleMessage"]],
  ["camera-angle", ["studio.cameraRule", "studio.cameraRuleMessage"]],
  ["eye-gaze", ["studio.gazeRule", "studio.gazeRuleMessage"]],
  ["lighting-time", ["studio.lightRule", "studio.lightRuleMessage"]],
  ["girl-count", ["studio.girlCountRule", "studio.girlCountRuleMessage"]],
  ["solo-vs-multi", ["studio.soloRule", "studio.soloRuleMessage"]],
  ["main-posture", ["studio.postureRule", "studio.postureRuleMessage"]],
  ["environment-indoor-outdoor", ["studio.environmentRule", "studio.environmentRuleMessage"]],
  ["footwear-conflict", ["studio.footwearRule", "studio.footwearRuleMessage"]],
  ["hair-length-conflict", ["studio.hairLengthRule", "studio.hairLengthRuleMessage"]],
  ["simple-vs-detailed-bg", ["studio.backgroundRule", "studio.backgroundRuleMessage"]],
]);

export function lintRuleText(rule: LintRule, t: Translate): { label: string; message?: string } {
  const keys = BUILTIN_RULE_COPY.get(rule.id);
  return keys ? { label: t(keys[0]), message: t(keys[1]) } : { label: rule.label, message: rule.message };
}

function matchesPattern(normKey: string, pattern: string): boolean {
  const clean = normalizeTokenKey(pattern);
  if (!clean) {
    return false;
  }
  if (clean.endsWith("*")) {
    return normKey.startsWith(clean.slice(0, -1));
  }
  return normKey === clean;
}

export function isExemptToken(raw: string, exemptPatterns: readonly string[]): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return true;
  }
  if (/^(?:BREAK|AND)$/i.test(trimmed) || trimmed.startsWith("<lora:") || trimmed.startsWith("embedding:")) {
    return true;
  }
  const key = normalizeTokenKey(trimmed);
  return exemptPatterns.some((pat) => matchesPattern(key, pat));
}

function evaluateRule(
  rule: LintRule,
  activeByNorm: ReadonlyMap<string, ResolvedTokenEntry[]>,
  t: Translate,
): PromptDiagnosticItem | null {
  if (!rule.enabled) {
    return null;
  }
  const { label, message } = lintRuleText(rule, t);
  if (rule.kind === "mutually-exclusive") {
    const hits: ResolvedTokenEntry[] = [];
    for (const tag of rule.tags) {
      const matched = activeByNorm.get(normalizeTokenKey(tag));
      if (matched) {
        hits.push(...matched);
      }
    }
    const distinctKeys = new Set(hits.map((h) => normalizeTokenKey(h.token.raw)));
    if (distinctKeys.size < 2) {
      return null;
    }
    return {
      id: `conflict:${rule.id}`,
      kind: "conflict",
      severity: rule.severity,
      ruleId: rule.id,
      message: message || `${label}: ${[...distinctKeys].join(" / ")}`,
      tags: [...distinctKeys],
      tokenIds: hits.map((h) => h.token.id),
    };
  }

  const leftHits: ResolvedTokenEntry[] = [];
  for (const tag of rule.left) {
    const matched = activeByNorm.get(normalizeTokenKey(tag));
    if (matched) {
      leftHits.push(...matched);
    }
  }
  const rightHits: ResolvedTokenEntry[] = [];
  for (const tag of rule.right) {
    const matched = activeByNorm.get(normalizeTokenKey(tag));
    if (matched) {
      rightHits.push(...matched);
    }
  }
  if (leftHits.length === 0 || rightHits.length === 0) {
    return null;
  }
  const matchedTags = [
    ...new Set([...leftHits, ...rightHits].map((h) => normalizeTokenKey(h.token.raw))),
  ];
  return {
    id: `conflict:${rule.id}`,
    kind: "conflict",
    severity: rule.severity,
    ruleId: rule.id,
    message: message || `${label}: ${matchedTags.join(" ↔ ")}`,
    tags: matchedTags,
    tokenIds: [...leftHits, ...rightHits].map((h) => h.token.id),
  };
}

export function detectRuleConflicts(
  activeEntries: readonly ResolvedTokenEntry[],
  rulesDoc: LintRulesDocument | null,
  t: Translate = defaultTranslate,
): PromptDiagnosticItem[] {
  if (!rulesDoc) {
    return [];
  }
  const activeByNorm = new Map<string, ResolvedTokenEntry[]>();
  for (const entry of activeEntries) {
    if (!entry.token.enabled || entry.suppressed) {
      continue;
    }
    if (isExemptToken(entry.token.raw, rulesDoc.exemptPatterns)) {
      continue;
    }
    const key = normalizeTokenKey(entry.token.raw);
    if (!key) {
      continue;
    }
    const bucket = activeByNorm.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      activeByNorm.set(key, [entry]);
    }
  }

  const diagnostics: PromptDiagnosticItem[] = [];
  for (const rule of rulesDoc.rules) {
    const hit = evaluateRule(rule, activeByNorm, t);
    if (hit) {
      diagnostics.push(hit);
    }
  }
  return diagnostics;
}
