import type { Translate } from "@/i18n/catalog";
import type { PromptBasePreset, PromptCollection, PromptScene } from "@/studio/contracts/document";
import { type ResolvedScenePrompt, type ResolvedTokenEntry, resolveScenePrompt } from "./inheritance";
import { normalizeTokenKey } from "./raw";

export interface CompiledSceneOutput {
  positive: string;
  negative: string;
  displayPositive: string;
  displayNegative: string;
  positiveTokens: ResolvedTokenEntry[];
  negativeTokens: ResolvedTokenEntry[];
  resolved: ResolvedScenePrompt;
}

function joinTokens(entries: readonly ResolvedTokenEntry[], masked: boolean): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const raw = entry.token.raw.trim();
    if (!entry.token.enabled || entry.suppressed || !raw) {
      continue;
    }
    if (raw === "BREAK" || raw === "AND") {
      parts.push(raw);
      continue;
    }
    const dedupeKey = normalizeTokenKey(raw);
    if (dedupeKey && seen.has(dedupeKey)) {
      continue;
    }
    if (dedupeKey) {
      seen.add(dedupeKey);
    }
    parts.push(masked && entry.token.redacted ? "•••" : raw);
  }
  const chunks: string[] = [];
  for (const part of parts) {
    if (part === "BREAK" || part === "AND") {
      if (chunks.length > 0) {
        chunks.push(part);
      }
      continue;
    }
    chunks.push(part);
  }
  let output = "";
  for (let i = 0; i < chunks.length; i += 1) {
    const cur = chunks[i] ?? "";
    const prev = i > 0 ? chunks[i - 1] ?? "" : "";
    if (i === 0) {
      output = cur;
    } else if (cur === "BREAK" || cur === "AND" || prev === "BREAK" || prev === "AND") {
      output = `${output} ${cur}`;
    } else {
      output = `${output}, ${cur}`;
    }
  }
  return output;
}

export function compileCollectionScene(
  collection: PromptCollection,
  preset: PromptBasePreset | null,
  scene?: PromptScene | null,
  t?: Translate,
): CompiledSceneOutput {
  const resolved = resolveScenePrompt(collection, preset, scene, t);
  const positiveTokens = [...resolved.inheritedPositive, ...resolved.scenePositive];
  const negativeTokens = [...resolved.inheritedNegative, ...resolved.sceneNegative];
  return {
    positive: joinTokens(positiveTokens, false),
    negative: joinTokens(negativeTokens, false),
    displayPositive: joinTokens(positiveTokens, true),
    displayNegative: joinTokens(negativeTokens, true),
    positiveTokens,
    negativeTokens,
    resolved,
  };
}
