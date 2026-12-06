import { request } from "./http";
import type { StudioSettings } from "@/lib/settings";

export type { StudioSettings } from "@/lib/settings";

export type AppSpace = "studio" | "hub";
export type HubTab = "vision" | "history" | "lora" | "compute";

export type ComputeTarget = StudioSettings["computeTarget"];
export type VisionComputeMode = StudioSettings["visionCompute"];
export type GpuPreset = StudioSettings["defaultGpu"];
export type Locale = StudioSettings["locale"];
export type AppearanceMode = StudioSettings["appearance"];
export type PalettePreset = StudioSettings["palette"];
export type AccentPreset = StudioSettings["accent"];
export type UiFontPreset = StudioSettings["uiFont"];
export type MonoFontPreset = StudioSettings["monoFont"];
export type TagFontPreset = StudioSettings["tagFont"];
export type UiFontSize = StudioSettings["uiFontSize"];
export type MonoFontSize = StudioSettings["monoFontSize"];
export type TagFontSize = StudioSettings["tagFontSize"];

export interface SystemInfo {
  dataDir: string;
  repoRoot: string;
  loraProjectsDir: string;
  blobsDir: string;
  settings: StudioSettings;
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

export interface JobSummary {
  id: string;
  kind: string;
  label: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  lineCount: number;
  error: string | null;
}

export interface JobSnapshot {
  id: string;
  kind: string;
  label: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  lines: string[];
  nextOffset: number;
  trainProgress?: LoraRemoteTrainProgress | null;
  waitingInput?: boolean;
  inputPrompt?: string | null;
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

export const systemApi = {
  getSystemInfo: () => request<SystemInfo>("/api/system/info"),
  listSystemFonts: () => request<{ fonts: string[] }>("/api/system/fonts"),
  updateSettings: (patch: Partial<StudioSettings>) =>
    request<{ settings: StudioSettings }>("/api/system/settings", {
      method: "POST",
      body: JSON.stringify(patch),
    }),

  listJobs: () => request<{ jobs: JobSummary[] }>("/api/jobs"),
  getJob: (jobId: string, offset = 0, signal?: AbortSignal) =>
    request<JobSnapshot>(`/api/jobs/${encodeURIComponent(jobId)}?offset=${offset}`, { signal }),
  sendJobInput: (jobId: string, text = "\n") =>
    request<JobSnapshot>(`/api/jobs/${encodeURIComponent(jobId)}/input`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  cancelJob: (jobId: string) =>
    request<JobSnapshot>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", body: "{}" }),

  getModelsStatus: () => request<{ models: ModelStatus[] }>("/api/models/status"),
  downloadModel: (id: string) =>
    request<{ ok: boolean; model: ModelStatus }>("/api/models/download", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
};
