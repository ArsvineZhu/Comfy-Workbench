import type {
  APIError,
  JobView,
  RunInputItem,
  RunOutputItem,
  RunView,
} from "@comfy-workbench/protocol";
import { isWorkbenchError, mediaUrl } from "../../../infra/ipc";
import { useI18n, type Locale, type MessageKey, type Translate } from "../../../infra/i18n";
import type { StudioInboundDraft } from "../../../infra/navigation";

export type OutputStageFilter = "all" | "final" | "hires" | "base";
export type RunStateFilter = "all" | "active" | "succeeded" | "failed";

export interface ComfyNodeErrorDetail {
  readonly promptId?: string;
  readonly nodeId?: string;
  readonly nodeType?: string;
  readonly exceptionType?: string;
  readonly exceptionMessage?: string;
  readonly traceback?: readonly string[];
}

export function useRunsText(): {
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

export function runStateMessageKey(rawState: string): MessageKey | null {
  switch (rawState.trim().toLowerCase()) {
    case "running":
      return "run.state.running";
    case "succeeded":
      return "run.state.succeeded";
    case "failed":
      return "run.state.failed";
    case "interrupted":
      return "run.state.interrupted";
    case "cancelled":
      return "run.state.cancelled";
    case "compiling":
      return "run.state.compiling";
    case "queued":
      return "run.state.queued";
    default:
      return null;
  }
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

export function classifyOutputStageBucket(rawStage: string): Exclude<OutputStageFilter, "all"> {
  const s = rawStage.trim().toLowerCase();
  if (s === "final" || s === "saved") return "final";
  if (s === "hires" || s === "refined" || s === "upscaled" || s === "upscale") return "hires";
  return "base";
}

const STAGE_SORT_PRIORITY: Readonly<Record<string, number>> = {
  final: 0,
  hires: 1,
  refined: 2,
  base: 3,
  saved: 4,
  wash: 5,
  pose: 6,
  preview: 7,
};

export function sortRunOutputs(outputs: readonly RunOutputItem[]): RunOutputItem[] {
  return [...outputs].sort((a, b) => {
    const pa = STAGE_SORT_PRIORITY[a.stage.toLowerCase()] ?? 9;
    const pb = STAGE_SORT_PRIORITY[b.stage.toLowerCase()] ?? 9;
    return pa !== pb ? pa - pb : a.position - b.position;
  });
}

export function filterOutputsByStage(
  outputs: readonly RunOutputItem[],
  stageFilter: OutputStageFilter,
): RunOutputItem[] {
  const ordered = sortRunOutputs(outputs);
  if (stageFilter === "all") return ordered;
  return ordered.filter((item) => classifyOutputStageBucket(item.stage) === stageFilter);
}

function parseSingleNodeError(raw: unknown): ComfyNodeErrorDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const promptId = typeof rec["promptId"] === "string" ? rec["promptId"] : undefined;
  const nodeId = typeof rec["nodeId"] === "string" ? rec["nodeId"] : undefined;
  const nodeType = typeof rec["nodeType"] === "string" ? rec["nodeType"] : undefined;
  const exceptionType = typeof rec["exceptionType"] === "string" ? rec["exceptionType"] : undefined;
  const exceptionMessage =
    typeof rec["exceptionMessage"] === "string" ? rec["exceptionMessage"] : undefined;
  const traceback = Array.isArray(rec["traceback"])
    ? rec["traceback"].filter((line): line is string => typeof line === "string")
    : undefined;
  if (!nodeId && !nodeType && !exceptionType && !exceptionMessage) return null;
  return {
    ...(promptId ? { promptId } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(nodeType ? { nodeType } : {}),
    ...(exceptionType ? { exceptionType } : {}),
    ...(exceptionMessage ? { exceptionMessage } : {}),
    ...(traceback && traceback.length > 0 ? { traceback } : {}),
  };
}

export function extractRunNodeError(
  run: RunView,
  job?: JobView | null,
): ComfyNodeErrorDetail | null {
  const jobNodeErr = parseSingleNodeError(job?.error?.params?.["nodeError"]);
  if (jobNodeErr) return jobNodeErr;
  const jobNodeErrMap = job?.error?.params?.["nodeErrors"];
  if (jobNodeErrMap && typeof jobNodeErrMap === "object") {
    for (const val of Object.values(jobNodeErrMap as Record<string, unknown>)) {
      const parsed = parseSingleNodeError(val);
      if (parsed) return parsed;
    }
  }
  const runDirect = parseSingleNodeError(run.params["nodeError"]);
  if (runDirect) return runDirect;
  const runErrObj = run.params["error"];
  if (runErrObj && typeof runErrObj === "object") {
    const nested = (runErrObj as Record<string, unknown>)["params"];
    if (nested && typeof nested === "object") {
      const fromNested = parseSingleNodeError((nested as Record<string, unknown>)["nodeError"]);
      if (fromNested) return fromNested;
    }
    const directFromErr = parseSingleNodeError(runErrObj);
    if (directFromErr) return directFromErr;
  }
  return null;
}

export function extractRunApiError(run: RunView, job?: JobView | null): APIError | null {
  if (job?.error) return job.error;
  const raw = run.params["error"];
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec["code"] === "string") {
      return {
        code: rec["code"] as APIError["code"],
        ...(typeof rec["message"] === "string" ? { message: rec["message"] } : {}),
        retryable: Boolean(rec["retryable"]),
        traceId: typeof rec["traceId"] === "string" ? rec["traceId"] : "",
        ...(typeof rec["suggestion"] === "string" ? { suggestion: rec["suggestion"] } : {}),
      };
    }
  }
  return null;
}

export interface StructuredRunParams {
  readonly workflowName: string;
  readonly seed: number | null;
  readonly collectionId: string | null;
  readonly sceneId: string | null;
  readonly checkpoint: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly steps: number | null;
  readonly cfg: number | null;
  readonly denoise: number | null;
  readonly sampler: string;
  readonly scheduler: string;
  readonly loras: readonly string[];
  readonly effectiveControls: ReadonlyArray<readonly [string, string]>;
  readonly promptNodeCount: number;
}

function findControlValue(controls: Record<string, unknown>, matchers: readonly string[]): unknown {
  for (const key of matchers) {
    if (key in controls) return controls[key];
  }
  for (const [k, v] of Object.entries(controls)) {
    const lower = k.toLowerCase();
    if (matchers.some((m) => lower.endsWith(`:${m.toLowerCase()}`) || lower === m.toLowerCase())) {
      return v;
    }
  }
  return undefined;
}

function asPositiveNumber(val: unknown): number | null {
  const n = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function extractStructuredRunParams(run: RunView): StructuredRunParams {
  const p = run.params ?? {};
  const workflowName =
    typeof p["workflowName"] === "string" && p["workflowName"] ? p["workflowName"] : run.workflowId;
  const rawSeed = p["seed"] ?? p["seedUsed"];
  const seed = typeof rawSeed === "number" && Number.isFinite(rawSeed) ? Math.trunc(rawSeed) : null;
  const collectionId =
    typeof p["collectionId"] === "string" && p["collectionId"] ? p["collectionId"] : null;
  const sceneId = typeof p["sceneId"] === "string" && p["sceneId"] ? p["sceneId"] : null;
  const effMap =
    p["effectiveControls"] && typeof p["effectiveControls"] === "object"
      ? (p["effectiveControls"] as Record<string, unknown>)
      : {};
  const checkpointRaw = findControlValue(effMap, ["checkpoint", "ckpt_name"]);
  const checkpoint = typeof checkpointRaw === "string" ? checkpointRaw : "";
  const width = asPositiveNumber(findControlValue(effMap, ["width"]));
  const height = asPositiveNumber(findControlValue(effMap, ["height"]));
  const steps = asPositiveNumber(findControlValue(effMap, ["steps"]));
  const cfg = asPositiveNumber(findControlValue(effMap, ["cfg"]));
  const denoise = asPositiveNumber(findControlValue(effMap, ["denoise"]));
  const samplerRaw = findControlValue(effMap, ["sampler_name", "sampler"]);
  const schedulerRaw = findControlValue(effMap, ["scheduler"]);
  const loras: string[] = [];
  for (const [k, v] of Object.entries(effMap)) {
    if (
      typeof v === "string" &&
      v.trim() &&
      v !== "None" &&
      (k.toLowerCase().includes("lora") || v.toLowerCase().endsWith(".safetensors")) &&
      v !== checkpoint
    ) {
      if (!loras.includes(v)) loras.push(v);
    }
  }
  const effectiveControls: Array<readonly [string, string]> = Object.entries(effMap)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v) : String(v)]);
  const promptGraph =
    p["promptGraph"] && typeof p["promptGraph"] === "object"
      ? (p["promptGraph"] as Record<string, unknown>)
      : null;
  const promptNodeCount = promptGraph ? Object.keys(promptGraph).length : 0;
  return {
    workflowName,
    seed,
    collectionId,
    sceneId,
    checkpoint,
    width,
    height,
    steps,
    cfg,
    denoise,
    sampler: typeof samplerRaw === "string" ? samplerRaw : "",
    scheduler: typeof schedulerRaw === "string" ? schedulerRaw : "",
    loras,
    effectiveControls,
    promptNodeCount,
  };
}

export function buildStudioDraftFromRun(
  run: RunView,
  inputs: readonly RunInputItem[],
  fallbackTitle: string,
): Omit<StudioInboundDraft, "id"> {
  const structured = extractStructuredRunParams(run);
  const p = run.params ?? {};
  const rawOverrides =
    p["overrides"] && typeof p["overrides"] === "object"
      ? (p["overrides"] as Record<string, unknown>)
      : p["effectiveControls"] && typeof p["effectiveControls"] === "object"
        ? (p["effectiveControls"] as Record<string, unknown>)
        : {};
  const inputAssets: Record<string, string> = {};
  if (p["inputAssets"] && typeof p["inputAssets"] === "object") {
    for (const [k, v] of Object.entries(p["inputAssets"] as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        inputAssets[k] = v.trim();
      }
    }
  }
  for (const item of inputs) {
    if (item.assetSha256) {
      const key = item.bindingKey || `${item.nodeId}:${item.inputName}`;
      inputAssets[key] = item.assetSha256;
    }
  }
  return {
    title: run.title || fallbackTitle,
    positive: run.positive,
    negative: run.negative,
    workflowName: structured.workflowName || null,
    overrides: rawOverrides,
    inputAssets,
    ...(structured.seed !== null ? { seedUsed: structured.seed } : {}),
    collectionId: structured.collectionId,
    sceneId: structured.sceneId,
    source: "history",
  };
}

export function formatCompactRunMeta(structured: StructuredRunParams): string {
  const parts: string[] = [];
  if (structured.width && structured.height) {
    parts.push(`${structured.width}×${structured.height}`);
  }
  if (structured.steps !== null) parts.push(`${structured.steps}st`);
  if (structured.cfg !== null) parts.push(`CFG ${structured.cfg}`);
  if (structured.seed !== null) parts.push(`#${structured.seed}`);
  return parts.join(" · ");
}

export function diffPromptTags(
  previousPrompt: string,
  currentPrompt: string,
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const split = (text: string) =>
    text
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const prevList = split(previousPrompt);
  const curList = split(currentPrompt);
  const prevSet = new Set(prevList.map((s) => s.toLowerCase()));
  const curSet = new Set(curList.map((s) => s.toLowerCase()));
  return {
    added: curList.filter((tag) => !prevSet.has(tag.toLowerCase())),
    removed: prevList.filter((tag) => !curSet.has(tag.toLowerCase())),
  };
}

export function isActiveRunState(state: string): boolean {
  return state === "queued" || state === "compiling" || state === "running";
}

export function formatRunTimestamp(iso: string, locale: Locale): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(dt);
  } catch {
    return dt.toISOString();
  }
}

export function formatRunsError(err: unknown): string {
  if (isWorkbenchError(err)) {
    return [err.api.message || err.api.code, err.api.suggestion].filter(Boolean).join(" — ");
  }
  return err instanceof Error ? err.message : String(err);
}

export async function copyRunsText(value: string): Promise<boolean> {
  if (!value) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Ignore clipboard unavailability in non-secure test contexts.
  }
  return false;
}
