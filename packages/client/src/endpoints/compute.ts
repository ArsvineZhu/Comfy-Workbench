import type {
  ActiveInstanceRequest,
  ColabAuthCompleteParams,
  ColabAuthStartResult,
  ColabFetchModelsPayload,
  ColabOkResult,
  ColabSessionStopResult,
  ColabSharePayload,
  ColabShareResponse,
  ColabStopPayload,
  ColabSyncPayload,
  ColabTunnelPayload,
  ColabUpPayload,
  ComputePreflightResponse,
  ComputeStatusSummary,
  CreateSshKeyResponse,
  InstanceDescriptor,
  JobSnapshot,
  LocalStopResponse,
  TunnelStatus,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createComputeEndpoints(client: WorkbenchClient) {
  return {
    listInstances(refresh = false, signal?: AbortSignal): Promise<InstanceDescriptor[]> {
      return client.get<InstanceDescriptor[]>("/api/compute/instances", {
        query: refresh ? { refresh: 1 } : undefined,
        signal,
      });
    },

    setActiveInstance(
      payload: string | ActiveInstanceRequest,
      signal?: AbortSignal,
    ): Promise<ComputeStatusSummary> {
      const body: ActiveInstanceRequest =
        typeof payload === "string" ? { url: payload } : payload;
      return client.put<ComputeStatusSummary>("/api/compute/active", body, { signal });
    },

    status(signal?: AbortSignal): Promise<ComputeStatusSummary> {
      return client.get<ComputeStatusSummary>("/api/compute/status", { signal });
    },

    preflight(signal?: AbortSignal): Promise<ComputePreflightResponse> {
      return client.get<ComputePreflightResponse>("/api/compute/preflight", { signal });
    },

    createSshKey(signal?: AbortSignal): Promise<CreateSshKeyResponse> {
      return client.post<CreateSshKeyResponse>("/api/compute/ssh-key", {}, { signal });
    },

    startLocal(signal?: AbortSignal): Promise<InstanceDescriptor> {
      return client.post<InstanceDescriptor>("/api/compute/local/start", undefined, { signal });
    },

    stopLocal(signal?: AbortSignal): Promise<LocalStopResponse> {
      return client.post<LocalStopResponse>("/api/compute/local/stop", undefined, { signal });
    },

    syncLocal(signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/compute/local/sync", {}, { signal });
    },

    colabAuthStart(signal?: AbortSignal): Promise<ColabAuthStartResult> {
      return client.post<ColabAuthStartResult>("/api/compute/colab/auth/start", undefined, {
        signal,
      });
    },

    colabAuthComplete(
      payload: ColabAuthCompleteParams,
      signal?: AbortSignal,
    ): Promise<ColabOkResult> {
      return client.post<ColabOkResult>("/api/compute/colab/auth/complete", payload, { signal });
    },

    colabAuthLogout(signal?: AbortSignal): Promise<ColabOkResult> {
      return client.post<ColabOkResult>("/api/compute/colab/auth/logout", undefined, { signal });
    },

    colabUp(
      payload?: string | Partial<ColabUpPayload>,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      const body: Partial<ColabUpPayload> =
        typeof payload === "string" ? { gpu: payload } : (payload ?? {});
      return client.post<JobSnapshot>("/api/compute/colab/up", body, { signal });
    },

    colabTunnel(payload?: ColabTunnelPayload, signal?: AbortSignal): Promise<TunnelStatus> {
      return client.post<TunnelStatus>("/api/compute/colab/tunnel", payload ?? {}, { signal });
    },

    colabStop(payload?: ColabStopPayload, signal?: AbortSignal): Promise<ColabSessionStopResult> {
      return client.post<ColabSessionStopResult>("/api/compute/colab/stop", payload ?? {}, {
        signal,
      });
    },

    colabFetchModels(
      payload?: Partial<ColabFetchModelsPayload>,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/compute/colab/fetch-models", payload ?? {}, { signal });
    },

    colabSync(payload?: Partial<ColabSyncPayload>, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/compute/colab/sync", payload ?? {}, { signal });
    },

    colabShare(payload?: ColabSharePayload, signal?: AbortSignal): Promise<ColabShareResponse> {
      return client.post<ColabShareResponse>("/api/compute/colab/share", payload ?? {}, { signal });
    },
  };
}
