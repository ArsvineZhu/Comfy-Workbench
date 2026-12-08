import type {
  ActiveInstanceRequest,
  ColabAuthCompleteParams,
  ColabAuthStartResult,
  ColabAuthState,
  ComputeStatusSummary,
  InstanceDescriptor,
  JobSnapshot,
  JsonValue,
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

    preflight(signal?: AbortSignal): Promise<JsonValue> {
      return client.get<JsonValue>("/api/compute/preflight", { signal });
    },

    createSshKey(signal?: AbortSignal): Promise<{ ok: boolean; path?: string; ready: boolean }> {
      return client.post<{ ok: boolean; path?: string; ready: boolean }>(
        "/api/compute/ssh-key",
        {},
        { signal },
      );
    },

    startLocal(signal?: AbortSignal): Promise<InstanceDescriptor> {
      return client.post<InstanceDescriptor>("/api/compute/local/start", undefined, { signal });
    },

    stopLocal(signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.post<{ ok: boolean }>("/api/compute/local/stop", undefined, { signal });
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
    ): Promise<ColabAuthState> {
      return client.post<ColabAuthState>("/api/compute/colab/auth/complete", payload, { signal });
    },

    colabAuthLogout(signal?: AbortSignal): Promise<ColabAuthState> {
      return client.post<ColabAuthState>("/api/compute/colab/auth/logout", undefined, { signal });
    },

    colabUp(payload?: string | JsonValue, signal?: AbortSignal): Promise<JobSnapshot> {
      const body = typeof payload === "string" ? { gpu: payload } : (payload ?? {});
      return client.post<JobSnapshot>("/api/compute/colab/up", body, { signal });
    },

    colabTunnel(payload?: JsonValue, signal?: AbortSignal): Promise<TunnelStatus> {
      return client.post<TunnelStatus>("/api/compute/colab/tunnel", payload ?? {}, { signal });
    },

    colabStop(payload?: JsonValue, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.post<{ ok: boolean }>("/api/compute/colab/stop", payload ?? {}, { signal });
    },

    colabFetchModels(payload?: JsonValue, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/compute/colab/fetch-models", payload ?? {}, { signal });
    },

    colabSync(payload?: JsonValue, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>("/api/compute/colab/sync", payload ?? {}, { signal });
    },

    colabShare(payload?: JsonValue, signal?: AbortSignal): Promise<{ url: string }> {
      return client.post<{ url: string }>("/api/compute/colab/share", payload ?? {}, { signal });
    },
  };
}
