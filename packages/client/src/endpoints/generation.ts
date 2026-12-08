import type {
  BatchSummary,
  RunDetail,
  RunSummary,
  SubmitBatchRequest,
  SubmitGenerationRequest,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createGenerationEndpoints(client: WorkbenchClient) {
  return {
    submitGeneration(
      payload: SubmitGenerationRequest,
      signal?: AbortSignal,
    ): Promise<BatchSummary> {
      return client.post<BatchSummary>("/api/studio/generation/submit", payload, { signal });
    },

    submitBatch(payload: SubmitBatchRequest, signal?: AbortSignal): Promise<BatchSummary> {
      return client.post<BatchSummary>("/api/studio/batches/submit", payload, { signal });
    },

    listRuns(limit?: number, signal?: AbortSignal): Promise<RunSummary[]> {
      return client.get<RunSummary[]>("/api/runs", { query: { limit }, signal });
    },

    getRun(submissionId: string, signal?: AbortSignal): Promise<RunDetail> {
      return client.get<RunDetail>(`/api/runs/${encodeURIComponent(submissionId)}`, { signal });
    },

    getBatch(batchId: string, signal?: AbortSignal): Promise<BatchSummary> {
      return client.get<BatchSummary>(`/api/batches/${encodeURIComponent(batchId)}`, { signal });
    },

    cancelBatch(batchId: string, signal?: AbortSignal): Promise<BatchSummary> {
      return client.post<BatchSummary>(
        `/api/batches/${encodeURIComponent(batchId)}/cancel`,
        undefined,
        { signal },
      );
    },
  };
}
