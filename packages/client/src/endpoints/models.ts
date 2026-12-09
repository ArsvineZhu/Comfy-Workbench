import type {
  JobSnapshot,
  ModelDownloadPayload,
  ModelEntry,
  ModelInventorySummary,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createModelsEndpoints(client: WorkbenchClient) {
  return {
    listModels(signal?: AbortSignal): Promise<ModelInventorySummary> {
      return client.get<ModelInventorySummary>("/api/models", { signal });
    },

    verifyModel(modelId: string, signal?: AbortSignal): Promise<ModelEntry> {
      return client.post<ModelEntry>(
        `/api/models/${encodeURIComponent(modelId)}/verify`,
        undefined,
        { signal },
      );
    },

    downloadModel(
      modelId: string,
      payload?: Partial<ModelDownloadPayload>,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/models/${encodeURIComponent(modelId)}/download`,
        payload,
        { signal },
      );
    },
  };
}
