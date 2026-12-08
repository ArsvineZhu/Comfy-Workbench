import type { ComputeStatusSummary, InstanceDescriptor } from "@comfy-workbench/protocol";
import { selectCompute } from "@/lib/settings";
import { workbenchApi } from "./http";
import { adaptProtocolJob, type ComputeTarget, type GpuPreset, type JobSnapshot } from "./system";

export interface ComfyInstance {
  id: string;
  kind: "colab" | "local";
  name: string;
  sessionName: string | null;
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
}

export interface ComputePreflight {
  colabCli: { ready: boolean; path: string; error: string };
  sshClient: { ready: boolean; path: string };
  sshKey: { ready: boolean; path: string };
  googleAuth: { authenticated: boolean; source: string; detail: string };
  hfTokenConfigured: boolean;
  manifestReady: boolean;
}

function adaptInstance(desc: InstanceDescriptor): ComfyInstance {
  return {
    id: desc.id,
    kind: desc.kind === "colab" ? "colab" : "local",
    name: desc.name,
    sessionName: desc.sessionName ?? null,
    url: desc.url,
    online: desc.online,
    checkpoints: [],
    loras: [],
    hardware: desc.hardware ?? null,
  };
}

function adaptInstancesResponse(
  instances: InstanceDescriptor[],
  active?: InstanceDescriptor | null,
): StudioInstancesResponse {
  const adapted = instances.map(adaptInstance);
  const chosen = active
    ? adaptInstance(active)
    : (adapted.find((item) => item.online) ?? adapted[0] ?? {
        id: "local",
        kind: "local" as const,
        name: "Local ComfyUI",
        sessionName: null,
        url: "",
        online: false,
        checkpoints: [],
        loras: [],
        hardware: null,
      });
  return {
    active: {
      url: chosen.url,
      kind: chosen.kind,
      name: chosen.name,
      online: chosen.online,
      hardware: chosen.hardware,
    },
    instances: adapted,
  };
}

function adaptComputeStatus(
  summary: ComputeStatusSummary,
  rawSettings: Record<string, string> = {},
): ComputeStatus {
  const settings = selectCompute(rawSettings);
  return {
    defaultTarget: settings.computeTarget,
    defaultGpu: settings.defaultGpu,
    defaultStageProfile: settings.defaultStageProfile,
    colabAvailable: summary.colabAuth.authenticated,
    usage: summary.colabUsage
      ? {
          balance: summary.colabUsage.balance,
          rateHourly: summary.colabUsage.rateHourly,
          activeAssignments: summary.colabUsage.activeAssignments,
          estimatedHours: summary.colabUsage.estimatedHours ?? null,
        }
      : null,
    usageError: summary.colabUsageError ?? "",
    instances: summary.instances.map(adaptInstance),
    activeComfyUrl: summary.active?.url ?? "",
    localConfig: summary.localConfig ?? null,
  };
}

function adaptPreflight(raw: unknown): ComputePreflight {
  const rec = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const sshClient = (rec.sshClient ?? {}) as Record<string, unknown>;
  const sshKey = (rec.sshKey ?? {}) as Record<string, unknown>;
  const googleAuth = (rec.googleAuth ?? {}) as Record<string, unknown>;
  const colabCli = (rec.colabCli ?? {}) as Record<string, unknown>;
  return {
    colabCli: {
      ready: Boolean(colabCli.ready ?? rec.workerReady),
      path: typeof colabCli.path === "string" ? colabCli.path : "",
      error: typeof colabCli.error === "string" ? colabCli.error : "",
    },
    sshClient: {
      ready: Boolean(sshClient.ready),
      path: typeof sshClient.path === "string" ? sshClient.path : "",
    },
    sshKey: {
      ready: Boolean(sshKey.ready),
      path: typeof sshKey.path === "string" ? sshKey.path : "",
    },
    googleAuth: {
      authenticated: Boolean(googleAuth.authenticated),
      source: typeof googleAuth.source === "string" ? googleAuth.source : "",
      detail: typeof googleAuth.detail === "string" ? googleAuth.detail : "",
    },
    hfTokenConfigured: Boolean(rec.hfTokenConfigured),
    manifestReady: Boolean(rec.manifestReady),
  };
}

export const computeApi = {
  getStatus: async (): Promise<ComputeStatus> => {
    const [summary, settings] = await Promise.all([
      workbenchApi.compute.status(),
      workbenchApi.system.getSettings().catch(() => ({}) as Record<string, string>),
    ]);
    return adaptComputeStatus(summary, settings);
  },

  getPreflight: async (): Promise<ComputePreflight> =>
    adaptPreflight(await workbenchApi.compute.preflight()),

  getStudioInstance: async (refresh = false, signal?: AbortSignal): Promise<StudioInstancesResponse> => {
    const [status, instances] = await Promise.all([
      workbenchApi.compute.status(signal),
      refresh ? workbenchApi.compute.listInstances(true, signal) : Promise.resolve(null),
    ]);
    return adaptInstancesResponse(instances ?? status.instances, status.active);
  },

  selectStudioInstance: async (url: string | null): Promise<StudioInstancesResponse> => {
    const summary = await workbenchApi.compute.setActiveInstance(url ?? "");
    return adaptInstancesResponse(summary.instances, summary.active);
  },

  authStart: async () => {
    const res = await workbenchApi.compute.colabAuthStart();
    return { flowId: res.flowId, authUrl: res.authUrl };
  },

  authComplete: async (flowId: string, code: string) => {
    const res = await workbenchApi.compute.colabAuthComplete({ flowId, code });
    return { ok: res.authenticated };
  },

  authLogout: async () => {
    await workbenchApi.compute.colabAuthLogout();
    return { ok: true };
  },

  createSshKey: async () => {
    const res = await workbenchApi.compute.createSshKey();
    return { ok: res.ok, path: res.path ?? "", ready: res.ready };
  },

  colabFetchModels: async (payload: { session?: string; verify?: boolean } = {}): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.compute.colabFetchModels(payload)),
  }),

  colabUp: async (payload: { gpu?: string; session?: string; profile?: string; ephemeral?: boolean }): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.compute.colabUp(payload)),
  }),

  colabTunnel: async (payload: { session?: string; port?: number } = {}) => {
    const status = await workbenchApi.compute.colabTunnel(payload);
    return { ok: status.active, url: status.url ?? "", online: status.online };
  },

  colabSync: async (payload: { session?: string; workflowsOnly?: boolean; pluginsOnly?: boolean; restart?: boolean } = {}): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.compute.colabSync(payload)),
  }),

  colabShare: (payload: { session?: string; remotePort?: number } = {}) =>
    workbenchApi.compute.colabShare(payload),

  colabDown: async (payload: { session?: string; all?: boolean } = {}) => {
    await workbenchApi.compute.colabStop(payload);
    return { stopped: payload.session ? [payload.session] : ["active"], sessions: [] };
  },

  localStart: async (): Promise<{ ok: boolean; url: string; online: boolean; alreadyRunning?: boolean }> => {
    const inst = await workbenchApi.compute.startLocal();
    return { ok: inst.online, url: inst.url, online: inst.online, alreadyRunning: false };
  },

  localSync: async (): Promise<{ job: JobSnapshot }> => ({
    job: adaptProtocolJob(await workbenchApi.compute.syncLocal()),
  }),
};
