import type {
  ActiveInstanceRequest,
  ColabAuthCompleteParams,
  ColabAuthStartResult,
  ColabAuthState,
  ComputeStatusSummary,
  InstanceDescriptor,
  JobSnapshot,
  TunnelStatus,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createComputeEndpoints(client: WorkbenchClient) {
  return {
    listInstances(signal?: AbortSignal): Promise<InstanceDescriptor[]> {
      return client.get<InstanceDescriptor[]>("/api/compute/instances", { signal });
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

    startLocal(signal?: AbortSignal): Promise<InstanceDescriptor> {
      return client.post<InstanceDescriptor>("/api/compute/local/start", undefined, { signal });
    },

    stopLocal(signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.post<{ ok: boolean }>("/api/compute/local/stop", undefined, { signal });
    },

    colabAuthStart(signal?: AbortSignal): Promise<ColabAuthStartResult> {
      return client.post<ColabAuthStartResult>("/api/compute/colab/auth/start", undefined, {
        signal,
      });
    },

    colabAuthComplete(
      payload: ColabAuthCompleteParams,
      signal?: AbortSignal,
    ): Promise<ColabAuthState> {
      return client.post<ColabAuthState>("/api/compute/colab/auth/complete", payload, { signal });
    },

    colabAuthLogout(signal?: AbortSignal): Promise<ColabAuthState> {
      return client.post<ColabAuthState>("/api/compute/colab/auth/logout", undefined, { signal });
    },

    colabUp(gpu?: string, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/compute/colab/up", gpu ? { gpu } : {}, { signal });
    },

    colabTunnel(signal?: AbortSignal): Promise<TunnelStatus> {
      return client.post<TunnelStatus>("/api/compute/colab/tunnel", undefined, { signal });
    },

    colabStop(signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.post<{ ok: boolean }>("/api/compute/colab/stop", undefined, { signal });
    },
  };
}
