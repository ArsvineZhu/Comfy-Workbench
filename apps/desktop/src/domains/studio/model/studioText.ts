import type { LintDiagnostic, LintRule } from "@comfy-workbench/protocol";
import { isWorkbenchError, mediaUrl } from "../../../infra/ipc";
import { useI18n, type Locale, type MessageKey, type Translate } from "../../../infra/i18n";

export function useStudioText(): {
  readonly locale: Locale;
  readonly t: Translate;
} {
  const { locale, t } = useI18n();
  return { locale, t };
}

export function resolveLivePreviewUrl(
  previewSha: string | null | undefined,
  fallbackVariant: "blob" | "thumb" = "blob",
): string | null {
  if (!previewSha) return null;
  const trimmed = previewSha.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("preview:")) {
    const id = trimmed.slice("preview:".length);
    return id ? `/_wb/media/preview/${encodeURIComponent(id)}` : null;
  }
  return mediaUrl(fallbackVariant, trimmed);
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

export function outputStageMessageKey(rawStage: string): MessageKey {
  switch (rawStage.trim().toLowerCase()) {
    case "final":
      return "prompts.output.final";
    case "hires":
    case "refined":
    case "upscale":
    case "upscaled":
      return "prompts.output.refined";
    case "base":
      return "prompts.output.base";
    case "pose":
      return "prompts.output.pose";
    case "wash":
      return "prompts.output.wash";
    case "saved":
      return "prompts.output.saved";
    default:
      return "prompts.output.preview";
  }
}

export function formatProvenanceLayer(layer: string, t: Translate): string {
  switch (layer) {
    case "preset":
      return t("studio.basePreset");
    case "shared":
    case "collection":
      return t("studio.collectionScope");
    case "scene":
      return t("studio.sceneScope");
    default:
      return t("studio.workflowDefault");
  }
}

export function formatTokenSourceLabel(rawSource: string, t: Translate): string {
  switch (rawSource.trim()) {
    case "shared.triggers":
    case "triggers":
      return t("studio.triggerWords");
    case "shared.style":
    case "style":
      return t("studio.collectionStyle");
    case "shared.character":
    case "character":
      return t("studio.characterTraits");
    case "shared.wardrobe":
    case "wardrobe":
      return t("studio.defaultWardrobe");
    case "shared.negative":
    case "negative":
      return t("studio.collectionNegative");
    case "scene.wardrobe":
      return t("studio.wardrobeLayer");
    case "scene.negative":
      return t("studio.sceneNegativeSource");
    default:
      return rawSource;
  }
}

export function formatDiagnosticDescription(
  diag: LintDiagnostic,
  rulesById: ReadonlyMap<string, LintRule>,
  t: Translate,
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
      return t("studio.unbalancedTagDiagnostic", { tag: firstTag });
    case "EMPTY_WEIGHT_GROUP":
      return t("studio.emptyWeightGroup", { tag: firstTag });
    case "INVALID_WEIGHT_SYNTAX":
      return t("studio.invalidWeightSyntax", { tag: firstTag });
    case "DUPLICATE_POSITIVE_TAG":
    case "DUPLICATE_NEGATIVE_TAG":
      return t("studio.duplicateTagDiagnostic", {
        count: diag.tokenIds?.length ?? 2,
        tag: firstTag,
      });
    case "CROSS_POLARITY_TAG":
      return t("studio.polarityDiagnostic", { tag: firstTag });
    case "MUTUALLY_EXCLUSIVE":
      return t("studio.mutuallyExclusiveDiagnostic", { tags: joinedTags });
    case "CONTRADICTION":
      return t("studio.contradictionDiagnostic", { tags: joinedTags });
    case "UNKNOWN_TAG":
      if (diag.suggestions && diag.suggestions.length > 0) {
        return t("studio.unknownWithSuggestions", {
          tag: firstTag,
          suggestions: diag.suggestions.slice(0, 3).join(", "),
        });
      }
      return t("studio.unknownWithAllowlist", { tag: firstTag });
    default:
      return joinedTags ? `${diag.code}: ${joinedTags}` : diag.code;
  }
}

export interface ExtractedImagePrompts {
  readonly positive: string;
  readonly negative: string;
  readonly parameters: ReadonlyArray<readonly [string, string]>;
}

function parseA1111TextChunk(raw: string): ExtractedImagePrompts {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let negIdx = -1;
  let paramsIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (negIdx < 0 && line.startsWith("Negative prompt:")) negIdx = i;
    if (paramsIdx < 0 && /^(?:Steps|Seed|Sampler|Model|Size)\s*:/i.test(line)) paramsIdx = i;
  }
  const posEnd = negIdx >= 0 ? negIdx : paramsIdx >= 0 ? paramsIdx : lines.length;
  const positive = lines.slice(0, posEnd).join("\n").trim();
  let negative = "";
  if (negIdx >= 0) {
    const negEnd = paramsIdx > negIdx ? paramsIdx : lines.length;
    const negLines = lines.slice(negIdx, negEnd);
    if (negLines[0]) {
      negLines[0] = negLines[0].replace(/^Negative prompt:\s*/i, "");
    }
    negative = negLines.join("\n").trim();
  }
  const parameters: Array<readonly [string, string]> = [];
  if (paramsIdx >= 0) {
    const paramText = lines.slice(paramsIdx).join(", ");
    for (const part of paramText.split(",")) {
      const colon = part.indexOf(":");
      if (colon > 0) {
        const k = part.slice(0, colon).trim();
        const v = part.slice(colon + 1).trim();
        if (k && v) parameters.push([k, v]);
      }
    }
  }
  return { positive, negative, parameters };
}

export function extractPromptsFromMetadata(
  meta: Record<string, unknown> | undefined,
): ExtractedImagePrompts {
  if (!meta) return { positive: "", negative: "", parameters: [] };
  if (typeof meta["parameters"] === "string" && meta["parameters"].trim()) {
    return parseA1111TextChunk(meta["parameters"]);
  }
  const positive = typeof meta["positive"] === "string" ? meta["positive"].trim() : "";
  const negative = typeof meta["negative"] === "string" ? meta["negative"].trim() : "";
  const parameters: Array<readonly [string, string]> = [];
  for (const [k, v] of Object.entries(meta)) {
    if (k === "positive" || k === "negative" || k === "prompt" || k === "workflow") continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      const str = String(v).trim();
      if (str) parameters.push([k, str]);
    }
  }
  if (!positive && meta["prompt"] && typeof meta["prompt"] === "object") {
    const texts: string[] = [];
    for (const node of Object.values(meta["prompt"] as Record<string, unknown>)) {
      if (!node || typeof node !== "object") continue;
      const inputs = (node as Record<string, unknown>)["inputs"];
      if (inputs && typeof inputs === "object") {
        const txt = (inputs as Record<string, unknown>)["text"];
        if (typeof txt === "string" && txt.trim()) texts.push(txt.trim());
      }
    }
    if (texts.length > 0) {
      return {
        positive: texts[0] ?? "",
        negative: texts[1] ?? negative,
        parameters,
      };
    }
  }
  return { positive, negative, parameters };
}
