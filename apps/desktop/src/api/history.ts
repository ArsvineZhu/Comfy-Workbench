import type { AssetNsfwVerdict, RunDetail, RunOutputDto } from "@comfy-workbench/protocol";
import type { NsfwVerdict } from "@/lib/nsfw";
import { workbenchApi } from "./http";

export type ControlValue = string | number | boolean;

export type RunOutputStage = "final" | "base" | "saved" | "pose" | "wash" | "refined" | "preview";

export interface ArchivedRunOutput {
  filename: string;
  subfolder: string;
  type: string;
  nodeExecutionId: string;
  cached: boolean;
  localSha256: string | null;
  localImageUrl?: string | null;
  localThumbUrl?: string | null;
  stage: RunOutputStage;
  width?: number;
  height?: number;
  sizeBytes?: number;
  nsfw?: NsfwVerdict | null;
}

interface RunControlSnapshot {
  key: string;
  label: string;
  labelEn?: string;
  group: string;
  kind: string;
  value: ControlValue;
  defaultValue: ControlValue;
  changed?: boolean;
}

interface RunInputImageSnapshot {
  key: string;
  label: string;
  labelEn?: string;
  value: string;
  sha256?: string | null;
  enabled?: boolean;
}

interface RunFlagSnapshot {
  key: string;
  label: string;
  labelEn?: string;
  value: boolean;
}

interface RunParamsSummary {
  checkpoint?: string | null;
  loras?: string[];
  width?: number | null;
  height?: number | null;
  steps?: number | null;
  cfg?: number | null;
  sampler?: string | null;
  scheduler?: string | null;
  denoise?: number | null;
  inputImages?: RunInputImageSnapshot[];
  activeFlags?: RunFlagSnapshot[];
}

export interface RunParamsSnapshot {
  workflowName: string;
  promptId?: string;
  seedUsed?: number | null;
  randomSeed?: boolean;
  batchSize?: number;
  collectionId?: string | null;
  collectionTitle?: string | null;
  sceneId?: string | null;
  sceneTitle?: string | null;
  durationMs?: number | null;
  errorMessage?: string | null;
  summary?: RunParamsSummary;
  controls?: RunControlSnapshot[];
  overrides?: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
}

export interface ArchivedRun {
  submissionId: string;
  instanceKind: string;
  instanceName: string;
  workflowId: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  title: string;
  positive: string;
  negative: string;
  outputs: ArchivedRunOutput[];
  params?: RunParamsSnapshot | null;
}

const VALID_STAGES = new Set<RunOutputStage>([
  "final",
  "base",
  "saved",
  "pose",
  "wash",
  "refined",
  "preview",
]);

function adaptOutputNsfw(verdict?: AssetNsfwVerdict | null): NsfwVerdict | null {
  if (!verdict) return null;
  return {
    isNsfw: verdict.isNsfw,
    level: verdict.level === "explicit" || verdict.level === "questionable" ? verdict.level : "safe",
    score: verdict.score,
    source: verdict.source,
  };
}

function adaptRunOutput(output: RunOutputDto): ArchivedRunOutput {
  const stage: RunOutputStage = VALID_STAGES.has(output.stage as RunOutputStage)
    ? (output.stage as RunOutputStage)
    : "saved";
  return {
    filename: output.filename,
    subfolder: output.subfolder,
    type: output.imageType,
    nodeExecutionId: output.nodeExecutionId,
    cached: Boolean(output.assetSha256),
    localSha256: output.assetSha256 ?? null,
    localImageUrl: output.mediaUrl ?? output.thumbUrl ?? null,
    localThumbUrl: output.thumbUrl ?? null,
    stage,
    width: output.width,
    height: output.height,
    sizeBytes: output.sizeBytes,
    nsfw: adaptOutputNsfw(output.nsfw),
  };
}

function adaptRunDetail(detail: RunDetail): ArchivedRun {
  const params =
    detail.params !== null && typeof detail.params === "object" && !Array.isArray(detail.params)
      ? (detail.params as unknown as RunParamsSnapshot)
      : null;
  return {
    submissionId: detail.summary.submissionId,
    instanceKind: detail.summary.instanceKind,
    instanceName: detail.summary.instanceName,
    workflowId: detail.summary.workflowId,
    state: detail.summary.state,
    createdAt: detail.summary.createdAt,
    updatedAt: detail.summary.updatedAt,
    title: detail.summary.title,
    positive: detail.positive,
    negative: detail.negative,
    outputs: detail.outputs.map(adaptRunOutput),
    params,
  };
}

export const historyApi = {
  listRuns: async (limit = 100): Promise<{ runs: ArchivedRun[] }> => {
    const details = await workbenchApi.generation.listRunsDetail(limit);
    return { runs: details.map(adaptRunDetail) };
  },

  getRun: async (submissionId: string, signal: AbortSignal): Promise<ArchivedRun> => {
    const detail = await workbenchApi.generation.getRun(submissionId, signal);
    return adaptRunDetail(detail);
  },

  deleteRun: (submissionId: string) => workbenchApi.generation.deleteRun(submissionId),
};
