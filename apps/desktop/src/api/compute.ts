import { request } from "./http";
import type { ComputeTarget, GpuPreset, JobSnapshot } from "./system";

export interface ComfyInstance {
  id: string;
  kind: "colab" | "local";
  name: string;
  url: string;
  online: boolean;
  checkpoints: string[];
  loras: string[];
  hardware: unknown;
}

interface StudioInstanceSummary {
  url: string;
  kind: "colab" | "local" | string;
  name: string;
  online: boolean;
  hardware: unknown;
}

export interface StudioInstancesResponse {
  active: StudioInstanceSummary;
  instances: ComfyInstance[];
}

interface ComputeUsage {
  balance: number;
  rateHourly: number;
  activeAssignments: number;
  estimatedHours: number | null;
}

interface LocalConfigInfo {
  mode: string;
  comfyRoot: string;
  port: number;
  listen: string;
  installed: boolean;
}

export interface ComputeStatus {
  defaultTarget: ComputeTarget;
  defaultGpu: GpuPreset;
  defaultStageProfile: string;
  colabAvailable: boolean;
  usage: ComputeUsage | null;
  usageError: string;
  instances: ComfyInstance[];
  activeComfyUrl: string;
  localConfig: LocalConfigInfo | null;
  studioInstance?: StudioInstancesResponse | null;
}

export interface ComputePreflight {
  colabCli: { ready: boolean; path: string; error: string };
  sshClient: { ready: boolean; path: string };
  sshKey: { ready: boolean; path: string };
  googleAuth: { authenticated: boolean; source: string; detail: string };
  hfTokenConfigured: boolean;
  manifestReady: boolean;
}

export const computeApi = {
  getStatus: () => request<ComputeStatus>("/api/compute/status"),
  getPreflight: () => request<ComputePreflight>("/api/compute/preflight"),
  getStudioInstance: (refresh = false) =>
    request<StudioInstancesResponse>(`/api/studio/instance${refresh ? "?refresh=1" : ""}`),
  selectStudioInstance: (url: string | null) =>
    request<StudioInstancesResponse>("/api/studio/instance", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),
  authStart: () => request<{ flowId: string; authUrl: string }>("/api/compute/auth/start", { method: "POST", body: "{}" }),
  authComplete: (flowId: string, code: string) =>
    request<{ ok: boolean }>("/api/compute/auth/complete", {
      method: "POST",
      body: JSON.stringify({ flowId, code }),
    }),
  authLogout: () => request<{ ok: boolean }>("/api/compute/auth/logout", { method: "POST", body: "{}" }),
  createSshKey: () =>
    request<{ ok: boolean; path: string; ready: boolean }>("/api/compute/ssh-key", { method: "POST", body: "{}" }),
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
  localStart: () =>
    request<{ ok: boolean; url: string; online: boolean; alreadyRunning?: boolean }>("/api/compute/local/start", {
      method: "POST",
      body: "{}",
    }),
  localSync: () => request<{ job: JobSnapshot }>("/api/compute/local/sync", { method: "POST", body: "{}" }),
};
