import type { NsfwVerdict } from "@/lib/nsfw";
import { request } from "./http";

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

export const historyApi = {
  listRuns: (limit = 100) => request<{ runs: ArchivedRun[] }>(`/api/history/runs?limit=${limit}`),
  getRun: (submissionId: string, signal: AbortSignal) =>
    request<ArchivedRun>(`/api/history/runs/${encodeURIComponent(submissionId)}`, { signal, cache: "no-store" }),
  deleteRun: (submissionId: string) =>
    request<{ ok: boolean }>(`/api/history/runs/${encodeURIComponent(submissionId)}`, { method: "DELETE" }),
};
