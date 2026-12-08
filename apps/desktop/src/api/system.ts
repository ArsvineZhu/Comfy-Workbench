import type {
  JobKind as ProtocolJobKind,
  JobLogEntry,
  JobSnapshot as ProtocolJobSnapshot,
  JobStatus as ProtocolJobStatus,
  ModelEntry,
} from "@comfy-workbench/protocol";
import { selectAppearance, selectCompute, type StudioSettings } from "@/lib/settings";
import { workbenchApi } from "./http";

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

export interface SystemInfo {
  dataDir: string;
  repoRoot: string;
  loraProjectsDir: string;
  blobsDir: string;
  settings: StudioSettings;
  version?: string;
  dictionaryRevision?: string;
  dictionaryEntryCount?: number;
}

export interface LoraRemoteTrainProgress {
  resumed: boolean;
  resumeBaseStep: number;
  sessionStep: number;
  cumulativeStep: number;
  totalSteps: number;
  currentEpoch: number | null;
  totalEpochs: number | null;
  percent: number;
  secPerIt: number | null;
  avrLoss: number | null;
  etaSeconds: number | null;
}

export type JobKind = ProtocolJobKind;
export type JobStatus = ProtocolJobStatus;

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
    || kind === "loraTag"
    || kind === "loraCalibrate"
    || kind === "loraPrepare"
  );
}

export function isTrainJobKind(kind: JobKind): boolean {
  return kind === "colabTrain" || kind === "colabAttachTrain";
}

export interface JobSummary {
  id: string;
  kind: JobKind;
  label: string;
  status: JobStatus;
  startedAt: string;
  finishedAt: string | null;
  lineCount: number;
  error: string | null;
}

export interface JobSnapshot {
  id: string;
  kind: JobKind;
  label: string;
  status: JobStatus;
  startedAt: string;
  finishedAt: string | null;
  lines: string[];
  nextOffset: number;
  trainProgress?: LoraRemoteTrainProgress | null;
  waitingInput?: boolean;
  inputPrompt?: string | null;
  pendingPromptId?: string | null;
  actionUrl?: string | null;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface ModelStatus {
  id: string;
  name: string;
  installed: boolean;
  path: string;
  sizeBytes: number;
  expectedBytes: number | null;
}

function normalizeSettings(raw: Record<string, string>): StudioSettings {
  return {
    ...selectCompute(raw),
    ...selectAppearance(raw),
  };
}

function extractTrainProgress(progress: unknown): LoraRemoteTrainProgress | null {
  if (typeof progress !== "object" || progress === null) return null;
  const rec = progress as Record<string, unknown>;
  if (typeof rec.percent === "number" && typeof rec.totalSteps === "number") {
    return progress as LoraRemoteTrainProgress;
  }
  return null;
}

export function adaptProtocolJob(job: ProtocolJobSnapshot, logs: JobLogEntry[] = []): JobSnapshot {
  const lines = logs.map((entry) => entry.message);
  const result =
    job.result !== null && job.result !== undefined && typeof job.result === "object" && !Array.isArray(job.result)
      ? (job.result as Record<string, unknown>)
      : null;
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    startedAt: job.startedAt ?? job.createdAt,
    finishedAt: job.finishedAt ?? null,
    lines,
    nextOffset: logs.length,
    trainProgress: extractTrainProgress(job.progress),
    waitingInput: job.status === "waitingInput" || Boolean(job.pendingPrompt),
    inputPrompt: job.pendingPrompt?.prompt ?? null,
    pendingPromptId: job.pendingPrompt?.promptId ?? null,
    actionUrl: job.pendingPrompt?.url ?? null,
    result,
    error: job.error ?? null,
  };
}

function adaptJobSummary(job: ProtocolJobSnapshot): JobSummary {
  return {
    id: job.id,
    kind: job.kind,
    label: job.label,
    status: job.status,
    startedAt: job.startedAt ?? job.createdAt,
    finishedAt: job.finishedAt ?? null,
    lineCount: 0,
    error: job.error ?? null,
  };
}

function adaptModelEntry(entry: ModelEntry): ModelStatus {
  return {
    id: entry.id,
    name: entry.name,
    installed: entry.status === "OK",
    path: `${entry.subDest}/${entry.saveAs}`,
    sizeBytes: entry.actualBytes ?? 0,
    expectedBytes: entry.expectedBytes ?? null,
  };
}

export const systemApi = {
  getSystemInfo: async (): Promise<SystemInfo> => {
    const [info, rawSettings] = await Promise.all([
      workbenchApi.system.info(),
      workbenchApi.system.getSettings(),
    ]);
    const dataDir = info.dataDir ?? "";
    const normalizedDir = dataDir.replace(/[\\/]+$/, "");
    return {
      dataDir,
      repoRoot: info.repoRoot ?? "",
      loraProjectsDir: normalizedDir ? `${normalizedDir}/lora_projects` : "",
      blobsDir: normalizedDir ? `${normalizedDir}/assets/blobs` : "",
      settings: normalizeSettings(rawSettings),
      version: info.version,
      dictionaryRevision: info.dictionaryRevision,
      dictionaryEntryCount: info.dictionaryEntryCount,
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
    const items = await workbenchApi.jobs.listJobs(100);
    return { jobs: items.map(adaptJobSummary) };
  },

  getJob: async (jobId: string, offset = 0, signal?: AbortSignal): Promise<JobSnapshot> => {
    const [job, logs] = await Promise.all([
      workbenchApi.jobs.getJob(jobId, signal),
      workbenchApi.jobs.getJobLogs(jobId, signal).catch(() => [] as JobLogEntry[]),
    ]);
    const adapted = adaptProtocolJob(job, logs);
    if (offset > 0 && offset <= adapted.lines.length) {
      return {
        ...adapted,
        lines: adapted.lines.slice(offset),
        nextOffset: adapted.lines.length,
      };
    }
    return adapted;
  },

  approveJob: async (jobId: string, approved = true): Promise<JobSnapshot> => {
    const job = await workbenchApi.jobs.approveJob(jobId, approved);
    return adaptProtocolJob(job);
  },

  sendJobInput: async (jobId: string, text = "\n", promptId = ""): Promise<JobSnapshot> => {
    const job = await workbenchApi.jobs.submitJobInput(jobId, {
      promptId,
      reply: text,
      cancelled: false,
    });
    return adaptProtocolJob(job);
  },

  cancelJob: async (jobId: string): Promise<JobSnapshot> => {
    const job = await workbenchApi.jobs.cancelJob(jobId);
    return adaptProtocolJob(job);
  },

  getModelsStatus: async (): Promise<{ models: ModelStatus[] }> => {
    const inv = await workbenchApi.models.listModels();
    return { models: inv.entries.map(adaptModelEntry) };
  },

  downloadModel: async (id: string): Promise<{ ok: boolean; job: JobSnapshot }> => {
    const job = await workbenchApi.models.downloadModel(id);
    return { ok: true, job: adaptProtocolJob(job) };
  },
};
