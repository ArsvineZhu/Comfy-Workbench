import type {
  JobKind as ProtocolJobKind,
  JobLogEntry,
  JobSnapshot as ProtocolJobSnapshot,
  JobStatus as ProtocolJobStatus,
  SettingsSchema,
  SystemInfoResponse,
  TrainingProgressSnapshot,
} from "@comfy-workbench/protocol";
import {
  type AppearanceMode,
  type ComputeTarget,
  type GpuPreset,
  selectAppearance,
  selectCompute,
  type StudioSettings,
  type UiFontSize,
  type VisionComputeMode,
} from "@/lib/appearance";
import type { Locale } from "@/i18n";
import { workbenchApi } from "./http";

export type {
  AppearanceMode,
  ComputeTarget,
  GpuPreset,
  Locale,
  StudioSettings,
  TrainingProgressSnapshot,
  UiFontSize,
  VisionComputeMode,
};

export type AppSpace = "studio" | "hub";
export type HubTab = "vision" | "history" | "lora" | "compute";

export interface SystemInfo extends SystemInfoResponse {
  settings: StudioSettings;
  schema: SettingsSchema;
}

export type JobKind = ProtocolJobKind;
export type JobStatus = ProtocolJobStatus;
export type JobSummary = ProtocolJobSnapshot;

export interface JobSnapshot extends ProtocolJobSnapshot {
  lines: string[];
  nextOffset: number;
}

export function isJobActiveStatus(status: JobStatus | undefined | null): boolean {
  return status === "queued" || status === "running" || status === "waitingInput" || status === "reconciling";
}

export function isJobCancellableStatus(status: JobStatus | undefined | null): boolean {
  return isJobActiveStatus(status) || status === "awaitingApproval";
}

export function isLoraJobKind(kind: JobKind): boolean {
  return (
    kind === "colabTrain"
    || kind === "colabAttachTrain"
    || kind === "loraTag"
    || kind === "loraWatermarkScan"
  );
}

export function isComputeJobKind(kind: JobKind | undefined): boolean {
  return (
    kind === "colabUp"
    || kind === "colabSync"
    || kind === "colabFetchModels"
    || kind === "localSync"
  );
}

export function isTrainJobKind(kind: JobKind): boolean {
  return kind === "colabTrain" || kind === "colabAttachTrain";
}

export function getTrainingProgress(
  job: Pick<ProtocolJobSnapshot, "progress"> | null | undefined,
): TrainingProgressSnapshot | null {
  return job?.progress?.kind === "trainingMetrics" ? job.progress : null;
}

export function withJobLogs(
  job: ProtocolJobSnapshot,
  logs: JobLogEntry[] = [],
  baseOffset = 0,
): JobSnapshot {
  const lines = logs.map((entry) => entry.message);
  const lastSeq = logs.at(-1)?.seq ?? 0;
  return {
    ...job,
    lines,
    nextOffset: Math.max(baseOffset + lines.length, lastSeq),
  };
}

function normalizeSettings(raw: Record<string, string>, schema?: SettingsSchema | null): StudioSettings {
  return {
    ...selectCompute(raw, schema),
    ...selectAppearance(raw, schema),
  };
}

export async function fetchSystemInfo(): Promise<SystemInfo> {
  const [info, rawSettings, schema] = await Promise.all([
    workbenchApi.system.info(),
    workbenchApi.system.getSettings(),
    workbenchApi.system.getSettingsSchema(),
  ]);
  return {
    ...info,
    settings: normalizeSettings(rawSettings, schema),
    schema,
  };
}

export async function updateStudioSettings(
  patch: Partial<StudioSettings>,
  schema?: SettingsSchema | null,
): Promise<StudioSettings> {
  const cleanPatch: Record<string, string> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v === "string") cleanPatch[k] = v;
  }
  return normalizeSettings(await workbenchApi.system.updateSettings(cleanPatch), schema);
}

export async function fetchJobSnapshot(
  jobId: string,
  offset = 0,
  signal?: AbortSignal,
): Promise<JobSnapshot> {
  const since = offset > 0 ? offset + 1 : 0;
  const [job, logs] = await Promise.all([
    workbenchApi.jobs.getJob(jobId, signal),
    workbenchApi.jobs.getJobLogs(jobId, since, signal),
  ]);
  return withJobLogs(job, logs, offset);
}
