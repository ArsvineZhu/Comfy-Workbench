import type {
  BatchSummary,
  JobSnapshot,
  RunDetail,
  RunSummary,
  SubmitBatchRequest,
  SubmitGenerationRequest,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface BatchActionResponse {
  batch?: BatchSummary;
  batchId?: string;
  cancelled?: boolean;
  job?: JobSnapshot | null;
}

export function createGenerationEndpoints(client: WorkbenchClient) {
  return {
    submitGeneration(
      payload: SubmitGenerationRequest,
      signal?: AbortSignal,
    ): Promise<BatchActionResponse> {
      return client.post<BatchActionResponse>("/api/studio/generation/submit", payload, { signal });
    },

    submitBatch(payload: SubmitBatchRequest, signal?: AbortSignal): Promise<BatchActionResponse> {
      return client.post<BatchActionResponse>("/api/studio/batches/submit", payload, { signal });
    },

    listRuns(limit?: number, signal?: AbortSignal): Promise<RunSummary[]> {
      return client.get<RunSummary[]>("/api/runs", { query: { limit }, signal });
    },

    listRunsDetail(limit?: number, signal?: AbortSignal): Promise<RunDetail[]> {
      return client.get<RunDetail[]>("/api/runs", { query: { limit, detail: true }, signal });
    },

    getRun(submissionId: string, signal?: AbortSignal): Promise<RunDetail> {
      return client.get<RunDetail>(`/api/runs/${encodeURIComponent(submissionId)}`, {
        cache: "no-store",
        signal,
      });
    },

    deleteRun(submissionId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      return client.delete<{ ok: boolean }>(`/api/runs/${encodeURIComponent(submissionId)}`, {
        signal,
      });
    },

    listBatches(signal?: AbortSignal): Promise<BatchSummary[]> {
      return client.get<BatchSummary[]>("/api/batches", { signal });
    },

    getCurrentBatch(signal?: AbortSignal): Promise<BatchSummary | null> {
      return client.get<BatchSummary | null>("/api/batches/current", { signal });
    },

    getBatch(batchId: string, signal?: AbortSignal): Promise<BatchSummary> {
      return client.get<BatchSummary>(`/api/batches/${encodeURIComponent(batchId)}`, { signal });
    },

    cancelBatch(batchId: string, signal?: AbortSignal): Promise<BatchActionResponse> {
      return client.post<BatchActionResponse>(
        `/api/batches/${encodeURIComponent(batchId)}/cancel`,
        undefined,
        { signal },
      );
    },

    resumeBatch(batchId: string, signal?: AbortSignal): Promise<BatchActionResponse> {
      return client.post<BatchActionResponse>(
        `/api/batches/${encodeURIComponent(batchId)}/resume`,
        undefined,
        { signal },
      );
    },
  };
}
