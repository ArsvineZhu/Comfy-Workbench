import { invoke } from "@tauri-apps/api/core";
import type {
  AssetDetail,
  AssetSummary,
  ArchivedRun,
  BackendConfig,
  ComputePreflight,
  ComputeReceipt,
  ComputeStatus,
  JobSnapshot,
  JobSummary,
  LoraAuditData,
  LoraBaseModelOption,
  LoraColabReadiness,
  LoraMaskRect,
  LoraPlan,
  LoraProject,
  LoraProjectDetail,
  LoraQuickTagGroup,
  ModelStatus,
  PromptWork,
  StudioSettings,
  SystemInfo,
  TagSearchHit,
  TagTranslationEntry,
} from "./types";

let cachedConfig: BackendConfig | null = null;

export async function getBackendConfig(): Promise<BackendConfig> {
  if (cachedConfig) {
    return cachedConfig;
  }
  const cfg = await invoke<BackendConfig>("get_backend_config");
  cachedConfig = cfg;
  return cfg;
}

export async function pingBackend(): Promise<boolean> {
  return invoke<boolean>("ping_backend");
}

export async function readClipboardImagePng(): Promise<string | null> {
  return invoke<string | null>("read_clipboard_image_png");
}

export async function writeClipboardText(text: string): Promise<void> {
  await invoke("write_clipboard_text", { text });
}

export async function captureScreenPng(): Promise<string | null> {
  return invoke<string | null>("capture_screen_png");
}

export async function openExternalUrl(url: string): Promise<void> {
  await invoke("open_external_url", { url });
}

export async function openLocalPath(path: string): Promise<void> {
  await invoke("open_local_path", { path });
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const cfg = await getBackendConfig();
  const headers = new Headers(init?.headers);
  if (cfg.token) {
    headers.set("Authorization", `Bearer ${cfg.token}`);
  }
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(`${cfg.baseUrl}${path}`, { ...init, headers });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!response.ok) {
        throw new Error(text);
      }
      throw new Error(`无效的 JSON 响应: ${path}`);
    }
  }
  if (!response.ok) {
    const err = parsed.error;
    const msg =
      typeof err === "string"
        ? err
        : typeof parsed.detail === "string"
          ? parsed.detail
          : `请求失败 (${response.status})`;
    throw new Error(msg);
  }
  return parsed as T;
}

export function resolveBackendUrl(path: string): string {
  if (!path.startsWith("/") || !cachedConfig) {
    return path;
  }
  return `${cachedConfig.baseUrl}${path}`;
}

export const api = {
  getSystemInfo: () => request<SystemInfo>("/api/system/info"),
  listSystemFonts: () => request<{ fonts: string[] }>("/api/system/fonts"),
  updateSettings: (patch: Partial<StudioSettings>) =>
    request<{ settings: StudioSettings }>("/api/system/settings", {
      method: "POST",
      body: JSON.stringify(patch),
    }),

  listJobs: () => request<{ jobs: JobSummary[] }>("/api/jobs"),
  getJob: (jobId: string, offset = 0) => request<JobSnapshot>(`/api/jobs/${encodeURIComponent(jobId)}?offset=${offset}`),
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

  listAssets: () => request<{ assets: AssetSummary[] }>("/api/assets"),
  importAssetBase64: (imageBase64: string, filename = "clipboard.png") =>
    request<{ asset: AssetSummary }>("/api/assets/import", {
      method: "POST",
      body: JSON.stringify({ imageBase64, filename }),
    }),
  getAssetDetail: (sha: string) => request<AssetDetail>(`/api/assets/${sha}`),
  deleteAsset: (sha: string) => request<{ ok: boolean }>(`/api/assets/${sha}`, { method: "DELETE" }),
  analyzeAsset: (
    sha: string,
    params: {
      threshold: number;
      colorCount: number;
      useSubjectMask: boolean;
      visionCompute?: string;
      paletteOnly?: boolean;
      force?: boolean;
    },
  ) =>
    request<AssetDetail>(`/api/vision/analyze/${sha}`, {
      method: "POST",
      body: JSON.stringify(params),
    }),
  searchTags: (q: string, limit = 30) =>
    request<{ items: TagSearchHit[] }>(`/api/vision/tags/search?q=${encodeURIComponent(q)}&limit=${limit}`),
  translateTags: (tags: string[]) =>
    request<{ translations: Record<string, TagTranslationEntry> }>("/api/vision/tags/translate", {
      method: "POST",
      body: JSON.stringify({ tags }),
    }),

  syncPromptHub: (payload: { instanceUrl?: string; instanceKind?: string; instanceName?: string } = {}) =>
    request<{ instanceUrl: string; syncedWorks: number; syncedRuns: number; cachedImages: number }>(
      "/api/prompt-hub/sync",
      { method: "POST", body: JSON.stringify(payload) },
    ),
  pushPrompt: (payload: { instanceUrl: string; positive: string; negative: string; title?: string; mode?: "new" | "replace" }) =>
    request<{ ok: boolean; detail: string }>("/api/prompt-hub/push", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  listWorks: () => request<{ works: PromptWork[] }>("/api/prompt-hub/works"),
  saveWork: (work: Partial<PromptWork>) =>
    request<{ work: PromptWork }>("/api/prompt-hub/works", { method: "POST", body: JSON.stringify(work) }),
  deleteWork: (id: string) => request<{ ok: boolean }>(`/api/prompt-hub/works/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listRuns: () => request<{ runs: ArchivedRun[] }>("/api/prompt-hub/runs"),
  deleteRun: (submissionId: string) =>
    request<{ ok: boolean }>(`/api/prompt-hub/runs/${encodeURIComponent(submissionId)}`, { method: "DELETE" }),

  getComputeStatus: () => request<ComputeStatus>("/api/compute/status"),
  getComputePreflight: () => request<ComputePreflight>("/api/compute/preflight"),
  authStart: () => request<{ flowId: string; authUrl: string }>("/api/compute/auth/start", { method: "POST", body: "{}" }),
  authComplete: (flowId: string, code: string) =>
    request<{ ok: boolean }>("/api/compute/auth/complete", {
      method: "POST",
      body: JSON.stringify({ flowId, code }),
    }),
  authLogout: () => request<{ ok: boolean }>("/api/compute/auth/logout", { method: "POST", body: "{}" }),
  createSshKey: () => request<{ ok: boolean; path: string; ready: boolean }>("/api/compute/ssh-key", { method: "POST", body: "{}" }),
  colabFetchModels: (payload: { session?: string; verify?: boolean } = {}) =>
    request<{ job: JobSnapshot }>("/api/compute/colab/fetch-models", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  colabUp: (payload: { gpu?: string; session?: string; profile?: string; ephemeral?: boolean }) =>
    request<{ job: JobSnapshot }>("/api/compute/colab/up", { method: "POST", body: JSON.stringify(payload) }),
  colabTunnel: (payload: { session?: string; port?: number } = {}) =>
    request<{ ok: boolean; url: string; online: boolean }>("/api/compute/colab/tunnel", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  colabSync: (payload: { session?: string; workflowsOnly?: boolean; pluginsOnly?: boolean; restart?: boolean } = {}) =>
    request<{ job: JobSnapshot }>("/api/compute/colab/sync", { method: "POST", body: JSON.stringify(payload) }),
  colabShare: (payload: { session?: string; remotePort?: number } = {}) =>
    request<{ url: string }>("/api/compute/colab/share", { method: "POST", body: JSON.stringify(payload) }),
  colabDown: (payload: { session?: string; all?: boolean } = {}) =>
    request<{ stopped: string[]; sessions: unknown[] }>("/api/compute/colab/down", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  localStart: () => request<{ ok: boolean; url: string; online: boolean; alreadyRunning?: boolean }>("/api/compute/local/start", { method: "POST", body: "{}" }),
  localSync: () => request<{ job: JobSnapshot }>("/api/compute/local/sync", { method: "POST", body: "{}" }),

  listLoraBaseModels: () => request<{ models: LoraBaseModelOption[] }>("/api/lora/base-models"),
  listLoraProjects: () => request<{ projects: LoraProject[] }>("/api/lora/projects"),
  createLoraProject: (payload: {
    name: string;
    preset: "lora" | "locon";
    triggerWord: string;
    baseModel?: string;
    predictionType?: "eps" | "v_prediction";
  }) =>
    request<{ project: LoraProject }>("/api/lora/projects", { method: "POST", body: JSON.stringify(payload) }),
  updateLoraConfig: (
    name: string,
    payload: {
      preset?: "lora" | "locon";
      baseModel?: string;
      predictionType?: "eps" | "v_prediction";
      triggerWord?: string;
      targetSteps?: number;
      generalThreshold?: number;
      extraBlacklist?: string[];
      keepTags?: string[];
      quickTagGroups?: LoraQuickTagGroup[] | null;
      networkDim?: number | null;
      networkAlpha?: number | null;
      convDim?: number | null;
      convAlpha?: number | null;
      unetLr?: number | null;
    },
  ) =>
    request<{ project: LoraProject }>(`/api/lora/projects/${encodeURIComponent(name)}/config`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateLoraCaption: (name: string, payload: { sha256: string; captionOverride: string | null }) =>
    request<{ ok: boolean; sha256: string; captionOverride: string | null }>(
      `/api/lora/projects/${encodeURIComponent(name)}/caption`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  batchUpdateLoraTags: (
    name: string,
    payload: { sha256s: string[]; addTags?: string[]; removeTags?: string[] },
  ) =>
    request<{ ok: boolean; updatedCount: number; skippedCount: number }>(
      `/api/lora/projects/${encodeURIComponent(name)}/batch-tags`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  updateLoraMasks: (name: string, payload: { sha256: string; maskRects: LoraMaskRect[] }) =>
    request<{ ok: boolean; sha256: string; maskRects: LoraMaskRect[] }>(
      `/api/lora/projects/${encodeURIComponent(name)}/masks`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  deleteLoraItems: (name: string, payload: { relPaths?: string[]; sha256s?: string[] }) =>
    request<{ ok: boolean; deletedCount: number; remainingCount: number }>(
      `/api/lora/projects/${encodeURIComponent(name)}/delete-items`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  getLoraProject: (name: string) => request<LoraProjectDetail>(`/api/lora/projects/${encodeURIComponent(name)}`),
  addLoraItem: (name: string, payload: { sha256: string; groupFolder?: string; excluded?: boolean; captionOverride?: string | null }) =>
    request<{ ok: boolean }>(`/api/lora/projects/${encodeURIComponent(name)}/items`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  syncLoraRaw: (name: string) =>
    request<{ count: number }>(`/api/lora/projects/${encodeURIComponent(name)}/sync-raw`, { method: "POST", body: "{}" }),
  importLoraBatch: (name: string, files: Array<{ filename: string; groupFolder: string; imageBase64: string }>) =>
    request<{ importedCount: number }>(`/api/lora/projects/${encodeURIComponent(name)}/import-batch`, {
      method: "POST",
      body: JSON.stringify({ files }),
    }),
  excludeLoraRelPath: (name: string, relPath: string, excluded: boolean) =>
    request<{ auditReport: string; auditData: LoraAuditData }>(`/api/lora/projects/${encodeURIComponent(name)}/exclude`, {
      method: "POST",
      body: JSON.stringify({ relPath, excluded }),
    }),
  tagLoraProject: (name: string, payload: { force?: boolean; visionCompute?: string } = {}) =>
    request<{ newlyTagged: number; cachedHits: number; failed: number; compute?: ComputeReceipt }>(
      `/api/lora/projects/${encodeURIComponent(name)}/tag`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  auditLoraProject: (name: string) =>
    request<{ auditReport: string; auditData: LoraAuditData }>(`/api/lora/projects/${encodeURIComponent(name)}/audit`, {
      method: "POST",
      body: "{}",
    }),
  prepareLoraProject: (name: string) =>
    request<{
      preparedCount: number;
      downscaledCount: number;
      skippedExcluded: number;
      skippedCorrupt: number;
      auditReport: string;
      auditData: LoraAuditData;
    }>(`/api/lora/projects/${encodeURIComponent(name)}/prepare`, { method: "POST", body: "{}" }),
  planLoraProject: (name: string, payload: { preset: "lora" | "locon"; targetSteps: number | null }) =>
    request<{ plan: LoraPlan }>(`/api/lora/projects/${encodeURIComponent(name)}/plan`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  loraColabAction: (
    name: string,
    action: "push" | "setup" | "train" | "deploy",
    payload: { session: string; preset?: string; targetSteps?: number | null; resume?: boolean; checkpointName?: string },
  ) =>
    request<{ job: JobSnapshot }>(`/api/lora/projects/${encodeURIComponent(name)}/colab/${action}`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getLoraColabReadiness: (name: string, session?: string) =>
    request<LoraColabReadiness>(
      `/api/lora/projects/${encodeURIComponent(name)}/colab/readiness${session ? `?session=${encodeURIComponent(session)}` : ""}`,
    ),
  startLoraAutoTrain: (
    name: string,
    payload: { gpu?: string; session?: string; preset?: string; targetSteps?: number | null; resume?: boolean; autoDeploy?: boolean } = {},
  ) =>
    request<{ job: JobSnapshot }>(`/api/lora/projects/${encodeURIComponent(name)}/colab/auto-train`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  attachLoraTrain: (name: string, payload: { session: string }) =>
    request<{ job: JobSnapshot }>(`/api/lora/projects/${encodeURIComponent(name)}/colab/attach`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};
