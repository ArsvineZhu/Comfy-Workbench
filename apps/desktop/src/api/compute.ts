import type {
  ColabFetchModelsPayload,
  ColabSessionStopResult,
  ColabSharePayload,
  ColabShareResponse,
  ColabStopPayload,
  ColabSyncPayload,
  ColabTunnelPayload,
  ColabUpPayload,
  ComputePreflightResponse,
  ComputeStatusSummary,
  InstanceDescriptor,
  InstanceHardware,
  LocalStopResponse,
  StageCatalog,
  StageModelOption,
  StageProfileOption,
  TunnelStatus,
} from "@comfy-workbench/protocol";
import { workbenchApi } from "./http";
import { type JobSnapshot, withJobLogs } from "./system";

export type {
  ColabSessionStopResult,
  ColabShareResponse,
  ComputePreflightResponse,
  ComputeStatusSummary,
  InstanceDescriptor,
  InstanceHardware,
  LocalStopResponse,
  StageCatalog,
  StageModelOption,
  StageProfileOption,
};

export interface StudioInstancesResponse {
  active?: InstanceDescriptor;
  instances: InstanceDescriptor[];
}

export const computeApi = {
  getStatus: (signal?: AbortSignal): Promise<ComputeStatusSummary> =>
    workbenchApi.compute.status(signal),

  getPreflight: (signal?: AbortSignal): Promise<ComputePreflightResponse> =>
    workbenchApi.compute.preflight(signal),

  getStudioInstance: async (refresh = false, signal?: AbortSignal): Promise<StudioInstancesResponse> => {
    const [status, instances] = await Promise.all([
      workbenchApi.compute.status(signal),
      refresh ? workbenchApi.compute.listInstances(true, signal) : Promise.resolve(null),
    ]);
    return {
      active: status.active,
      instances: instances ?? status.instances,
    };
  },

  selectStudioInstance: async (url: string | null): Promise<StudioInstancesResponse> => {
    const summary = await workbenchApi.compute.setActiveInstance(url ?? "");
    return { active: summary.active, instances: summary.instances };
  },

  authStart: () => workbenchApi.compute.colabAuthStart(),

  authComplete: (flowId: string, code: string) =>
    workbenchApi.compute.colabAuthComplete({ flowId, code }),

  authLogout: () => workbenchApi.compute.colabAuthLogout(),

  createSshKey: () => workbenchApi.compute.createSshKey(),

  colabFetchModels: async (payload: Partial<ColabFetchModelsPayload> = {}): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.compute.colabFetchModels(payload)),
  }),

  colabUp: async (payload: Partial<ColabUpPayload> = {}): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.compute.colabUp(payload)),
  }),

  colabTunnel: (payload: ColabTunnelPayload = {}): Promise<TunnelStatus> =>
    workbenchApi.compute.colabTunnel(payload),

  colabSync: async (payload: Partial<ColabSyncPayload> = {}): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.compute.colabSync(payload)),
  }),

  colabShare: (payload: ColabSharePayload = {}): Promise<ColabShareResponse> =>
    workbenchApi.compute.colabShare(payload),

  colabStop: (payload: ColabStopPayload = {}): Promise<ColabSessionStopResult> =>
    workbenchApi.compute.colabStop(payload),

  localStart: (): Promise<InstanceDescriptor> => workbenchApi.compute.startLocal(),

  localStop: (): Promise<LocalStopResponse> => workbenchApi.compute.stopLocal(),

  localSync: async (): Promise<{ job: JobSnapshot }> => ({
    job: withJobLogs(await workbenchApi.compute.syncLocal()),
  }),
};
