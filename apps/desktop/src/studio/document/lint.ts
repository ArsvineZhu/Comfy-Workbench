import { defaultTranslate, type Translate } from "@/i18n/catalog";
import type { LintRulesDocument } from "@/studio/contracts/intelligence";
import type { SpellcheckHit } from "@/studio/integrations/keyword/keywordTypes";
import type { CompiledSceneOutput } from "./compile";
import { type PromptDiagnosticItem, detectRuleConflicts, isExemptToken } from "./conflicts";
import type { ResolvedTokenEntry } from "./inheritance";
import { hasBalancedDelimiters, normalizeTokenKey, stripWeightFromRaw } from "./raw";

function collectDuplicates(entries: readonly ResolvedTokenEntry[], prefix: string, t: Translate): PromptDiagnosticItem[] {
  const seen = new Map<string, ResolvedTokenEntry[]>();
  for (const entry of entries) {
    if (!entry.token.enabled || entry.suppressed) {
      continue;
    }
    const raw = entry.token.raw.trim();
    if (!raw || raw === "BREAK" || raw === "AND") {
      continue;
    }
    const key = normalizeTokenKey(raw);
    if (!key) {
      continue;
    }
    const bucket = seen.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      seen.set(key, [entry]);
    }
  }
  const items: PromptDiagnosticItem[] = [];
  for (const [key, list] of seen) {
    if (list.length > 1) {
      items.push({
        id: `dup:${prefix}:${key}`,
        kind: "duplicate",
        severity: "info",
        message: t("studio.duplicateTagDiagnostic", { count: list.length, tag: stripWeightFromRaw(list[0]?.token.raw ?? key) }),
        tags: [key],
        tokenIds: list.map((x) => x.token.id),
      });
    }
  }
  return items;
}

export function lintCompiledPrompt(
  compiled: CompiledSceneOutput,
  options: {
    lintEnabled: boolean;
    rulesDoc: LintRulesDocument | null;
    knownTags?: ReadonlyMap<string, SpellcheckHit>;
    translate?: Translate;
  },
): PromptDiagnosticItem[] {
  const results: PromptDiagnosticItem[] = [];
  const t = options.translate ?? defaultTranslate;
  const activePos = compiled.positiveTokens.filter((e) => e.token.enabled && !e.suppressed);
  const activeNeg = compiled.negativeTokens.filter((e) => e.token.enabled && !e.suppressed);

  for (const entry of [...activePos, ...activeNeg]) {
    if (!hasBalancedDelimiters(entry.token.raw)) {
      results.push({
        id: `syntax:${entry.token.id}`,
        kind: "syntax",
        severity: "warning",
        message: t("studio.unbalancedTagDiagnostic", { tag: entry.token.raw }),
        tags: [entry.token.raw],
        tokenIds: [entry.token.id],
      });
    }
  }

  results.push(...collectDuplicates(activePos, "pos", t));
  results.push(...collectDuplicates(activeNeg, "neg", t));

  const posMap = new Map<string, ResolvedTokenEntry>();
  for (const e of activePos) {
    const key = normalizeTokenKey(e.token.raw);
    if (key) {
      posMap.set(key, e);
    }
  }
  for (const e of activeNeg) {
    const key = normalizeTokenKey(e.token.raw);
    const hit = key ? posMap.get(key) : undefined;
    if (hit) {
      results.push({
        id: `cross:${key}`,
        kind: "cross-polarity",
        severity: "warning",
        message: t("studio.polarityDiagnostic", { tag: stripWeightFromRaw(e.token.raw) }),
        tags: [key],
        tokenIds: [hit.token.id, e.token.id],
      });
    }
  }

  if (!options.lintEnabled) {
    return results;
  }

  results.push(...detectRuleConflicts(activePos, options.rulesDoc, t));

  if (options.knownTags && options.knownTags.size > 0) {
    const exempt = options.rulesDoc?.exemptPatterns ?? [];
    for (const entry of activePos) {
      if (isExemptToken(entry.token.raw, exempt)) {
        continue;
      }
      const cleanRaw = stripWeightFromRaw(entry.token.raw);
      const key = normalizeTokenKey(cleanRaw);
      const check = key ? options.knownTags.get(key) : undefined;
      if (check && !check.known) {
        results.push({
          id: `unknown:${entry.token.id}`,
          kind: "unknown-tag",
          severity: "info",
          message:
            check.suggestions.length > 0
              ? t("studio.unknownWithSuggestions", { tag: cleanRaw, suggestions: check.suggestions.slice(0, 3).join(", ") })
              : t("studio.unknownWithAllowlist", { tag: cleanRaw }),
          tags: [cleanRaw],
          tokenIds: [entry.token.id],
          suggestions: check.suggestions,
        });
      }
    }
  }

  return results;
}
