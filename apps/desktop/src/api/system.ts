import { request } from "./http";

export type AppSpace = "studio" | "hub";
export type HubTab = "vision" | "history" | "lora" | "compute";

export type ComputeTarget = "cloud" | "local";
export type VisionComputeMode = "auto" | "cloud" | "local";
export type GpuPreset = "L4" | "A100" | "T4";
export type Locale = "zh-CN" | "en-US";
export type AppearanceMode = "dark" | "light" | "system";
export type PalettePreset = "graphite" | "slate" | "warm" | "oled";
export type AccentPreset = "blue" | "indigo" | "emerald" | "amber" | "rose";
export type UiFontPreset = "system" | "inter" | "noto" | "serif" | "custom";
export type MonoFontPreset = "system" | "jetbrains" | "cascadia" | "fira" | "sarasa" | "custom";
export type TagFontPreset = "ui" | "mono" | "inter" | "jetbrains" | "cascadia" | "fira" | "sarasa" | "custom";
export type UiFontSize = "compact" | "normal" | "comfortable";
export type MonoFontSize = "11" | "12" | "13" | "14";
export type TagFontSize = "10" | "11" | "12" | "13" | "14";

export interface StudioSettings {
  computeTarget: ComputeTarget;
  visionCompute: VisionComputeMode;
  defaultGpu: GpuPreset;
  defaultStageProfile: string;
  locale: Locale;
  appearance: AppearanceMode;
  palette: PalettePreset;
  accent: AccentPreset;
  uiFont: UiFontPreset;
  uiFontCustom: string;
  monoFont: MonoFontPreset;
  monoFontCustom: string;
  uiFontSize: UiFontSize;
  monoFontSize: MonoFontSize;
  tagFont: TagFontPreset;
  tagFontCustom: string;
  tagFontSize: TagFontSize;
  showTagTranslations?: "on" | "off";
}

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
  getJob: (jobId: string, offset = 0) =>
    request<JobSnapshot>(`/api/jobs/${encodeURIComponent(jobId)}?offset=${offset}`),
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
