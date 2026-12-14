import { useCallback } from "react";
import type { LintDiagnostic, LintRule } from "@comfy-workbench/protocol";
import { isWorkbenchError } from "../../../infra/ipc";
import { useI18n } from "../../../infra/i18n";

export type StudioTranslateFn = (key: string, fallback: string, params?: Record<string, string | number>) => string;

function interpolateParams(text: string, params?: Record<string, string | number>): string {
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (_, token: string) =>
    params[token] !== undefined ? String(params[token]) : `{${token}}`,
  );
}

export function useStudioText(): {
  readonly locale: "zh-CN" | "en-US";
  readonly t: (key: string, params?: Record<string, string | number>) => string;
  readonly tr: StudioTranslateFn;
} {
  const { locale, t } = useI18n();
  const tr: StudioTranslateFn = useCallback(
    (key, fallback, params) => {
      const resolved = t(key, params);
      return resolved && resolved !== key ? resolved : interpolateParams(fallback, params);
    },
    [t],
  );
  return { locale, t, tr };
}

export function formatWorkbenchErrorMessage(err: unknown): string {
  if (isWorkbenchError(err)) {
    const parts = [err.api.message || err.api.code];
    if (err.api.suggestion) parts.push(err.api.suggestion);
    return parts.filter(Boolean).join(" — ");
  }
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

export function formatTagPostCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

export function shortModelLabel(rawPath: string | undefined): string {
  if (!rawPath) return "";
  const normalized = rawPath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const filename = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  return filename.replace(/\.(?:safetensors|ckpt|pt|pth|bin)$/i, "");
}

export function formatProvenanceLayer(
  layer: string,
  tr: StudioTranslateFn,
): string {
  switch (layer) {
    case "preset":
      return tr("studio.basePreset", "Preset");
    case "shared":
    case "collection":
      return tr("studio.collectionScope", "Collection");
    case "scene":
      return tr("studio.sceneScope", "Scene");
    default:
      return tr("studio.workflowDefault", "Default");
  }
}

export function formatDiagnosticDescription(
  diag: LintDiagnostic,
  rulesById: ReadonlyMap<string, LintRule>,
  tr: StudioTranslateFn,
): string {
  const firstTag = diag.tags[0] ?? "";
  const joinedTags = diag.tags.join(", ");
  if (diag.ruleId) {
    const rule = rulesById.get(diag.ruleId);
    if (rule) {
      const ruleDetail = rule.message ? `${rule.label}: ${rule.message}` : rule.label;
      return `${ruleDetail} (${joinedTags})`;
    }
  }
  switch (diag.code) {
    case "UNBALANCED_BRACKETS":
      return tr("studio.unbalancedTagDiagnostic", "Unbalanced brackets: {tag}", { tag: firstTag });
    case "EMPTY_WEIGHT_GROUP":
      return tr("studio.emptyWeightGroup", "Empty weight group: {tag}", { tag: firstTag });
    case "INVALID_WEIGHT_SYNTAX":
      return tr("studio.invalidWeightSyntax", "Invalid weight syntax: {tag}", { tag: firstTag });
    case "DUPLICATE_POSITIVE_TAG":
    case "DUPLICATE_NEGATIVE_TAG":
      return tr("studio.duplicateTagDiagnostic", "Duplicate tag ({count} occurrences): {tag}", { count: diag.tokenIds?.length ?? 2, tag: firstTag });
    case "CROSS_POLARITY_TAG":
      return tr("studio.polarityDiagnostic", "Present in both positive and negative prompts: {tag}", { tag: firstTag });
    case "MUTUALLY_EXCLUSIVE":
      return tr("studio.mutuallyExclusiveDiagnostic", "Mutually exclusive tags active together: {tags}", { tags: joinedTags });
    case "CONTRADICTION":
      return tr("studio.contradictionDiagnostic", "Contradictory tags active together: {tags}", { tags: joinedTags });
    case "UNKNOWN_TAG":
      if (diag.suggestions && diag.suggestions.length > 0) {
        return tr("studio.unknownWithSuggestions", "Unknown tag “{tag}”. Did you mean: {suggestions}?", { tag: firstTag, suggestions: diag.suggestions.slice(0, 3).join(", ") });
      }
      return tr("studio.unknownWithAllowlist", "Unknown tag “{tag}” (can be added to the allowlist)", { tag: firstTag });
    default:
      return joinedTags ? `${diag.code}: ${joinedTags}` : diag.code;
  }
}

export async function copyToClipboardSafe(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback ignored in restricted environments.
  }
  return false;
}
