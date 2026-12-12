import type {
  JobKind as ProtocolJobKind,
  JobLogEntry,
  JobSnapshot as ProtocolJobSnapshot,
  JobStatus as ProtocolJobStatus,
  ModelEntry,
  SystemInfoResponse,
  TrainingProgressSnapshot,
} from "@comfy-workbench/protocol";
import { selectAppearance, selectCompute, type StudioSettings } from "@/lib/settings";
import { workbenchApi } from "./http";

export type { ModelEntry, TrainingProgressSnapshot };
export type { StudioSettings } from "@/lib/settings";

export type AppSpace = "studio" | "hub";
export type HubTab = "vision" | "history" | "lora" | "compute";

export type ComputeTarget = StudioSettings["computeTarget"];
export type VisionComputeMode = StudioSettings["visionCompute"];
export type GpuPreset = StudioSettings["defaultGpu"];
export type Locale = StudioSettings["locale"];
export type AppearanceMode = StudioSettings["appearance"];
export type PalettePreset = StudioSettings["palette"];
export type UiFontPreset = StudioSettings["uiFont"];
export type MonoFontPreset = StudioSettings["monoFont"];
export type TagFontPreset = StudioSettings["tagFont"];
export type UiFontSize = StudioSettings["uiFontSize"];

export interface SystemInfo extends SystemInfoResponse {
  loraProjectsDir: string;
  blobsDir: string;
  settings: StudioSettings;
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

function normalizeSettings(raw: Record<string, string>): StudioSettings {
  return {
    ...selectCompute(raw),
    ...selectAppearance(raw),
  };
}

export async function fetchSystemInfo(): Promise<SystemInfo> {
  const [info, rawSettings] = await Promise.all([
    workbenchApi.system.info(),
    workbenchApi.system.getSettings(),
  ]);
  const normalizedDir = (info.dataDir ?? "").replace(/[\\/]+$/, "");
  return {
    ...info,
    loraProjectsDir: normalizedDir ? `${normalizedDir}/lora_projects` : "",
    blobsDir: normalizedDir ? `${normalizedDir}/assets/blobs` : "",
    settings: normalizeSettings(rawSettings),
  };
}

export async function updateStudioSettings(patch: Partial<StudioSettings>): Promise<StudioSettings> {
  const cleanPatch: Record<string, string> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v === "string") cleanPatch[k] = v;
  }
  return normalizeSettings(await workbenchApi.system.updateSettings(cleanPatch));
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
