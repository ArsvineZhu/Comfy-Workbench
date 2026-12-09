import type {
  JobApprovePayload,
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
    || kind === "loraWatermarkScan"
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

export function withJobLogs(job: ProtocolJobSnapshot, logs: JobLogEntry[] = []): JobSnapshot {
  const lines = logs.map((entry) => entry.message);
  return {
    ...job,
    lines,
    nextOffset: lines.length,
  };
}

function normalizeSettings(raw: Record<string, string>): StudioSettings {
  return {
    ...selectCompute(raw),
    ...selectAppearance(raw),
  };
}

export const systemApi = {
  getSystemInfo: async (): Promise<SystemInfo> => {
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
  },

  listSystemFonts: () => workbenchApi.system.listFonts(),

  updateSettings: async (patch: Partial<StudioSettings>): Promise<{ settings: StudioSettings }> => {
    const cleanPatch: Record<string, string> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === "string") cleanPatch[k] = v;
    }
    const updated = await workbenchApi.system.updateSettings(cleanPatch);
    return { settings: normalizeSettings(updated) };
  },

  listJobs: async (): Promise<{ jobs: JobSummary[] }> => {
    const jobs = await workbenchApi.jobs.listJobs(100);
    return { jobs };
  },

  getJob: async (jobId: string, offset = 0, signal?: AbortSignal): Promise<JobSnapshot> => {
    const [job, logs] = await Promise.all([
      workbenchApi.jobs.getJob(jobId, signal),
      workbenchApi.jobs.getJobLogs(jobId, signal),
    ]);
    const snap = withJobLogs(job, logs);
    if (offset > 0 && offset <= snap.lines.length) {
      return {
        ...snap,
        lines: snap.lines.slice(offset),
        nextOffset: snap.lines.length,
      };
    }
    return snap;
  },

  approveJob: async (jobId: string, payload: boolean | JobApprovePayload = true): Promise<JobSnapshot> => {
    const job = await workbenchApi.jobs.approveJob(jobId, payload);
    return withJobLogs(job);
  },

  sendJobInput: async (jobId: string, text = "\n", promptId = ""): Promise<JobSnapshot> => {
    const job = await workbenchApi.jobs.submitJobInput(jobId, {
      promptId,
      reply: text,
      cancelled: false,
    });
    return withJobLogs(job);
  },

  cancelJob: async (jobId: string): Promise<JobSnapshot> => {
    const job = await workbenchApi.jobs.cancelJob(jobId);
    return withJobLogs(job);
  },

  getModelsStatus: async (): Promise<{ models: ModelEntry[] }> => {
    const inv = await workbenchApi.models.listModels();
    return { models: inv.entries };
  },

  verifyModel: (id: string): Promise<ModelEntry> => workbenchApi.models.verifyModel(id),

  downloadModel: async (id: string): Promise<{ ok: boolean; job: JobSnapshot }> => {
    const job = await workbenchApi.models.downloadModel(id);
    return { ok: true, job: withJobLogs(job) };
  },
};
