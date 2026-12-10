import type {
  JobApprovePayload,
  JobInputPayload,
  JobLogEntry,
  JobSnapshot,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createJobsEndpoints(client: WorkbenchClient) {
  return {
    listJobs(limit?: number, signal?: AbortSignal): Promise<JobSnapshot[]> {
      return client.get<JobSnapshot[]>("/api/jobs", { query: { limit }, signal });
    },

    getJob(jobId: string, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.get<JobSnapshot>(`/api/jobs/${encodeURIComponent(jobId)}`, { signal });
    },

    getJobLogs(
      jobId: string,
      sinceOrSignal?: number | AbortSignal,
      maybeSignal?: AbortSignal,
    ): Promise<JobLogEntry[]> {
      const since = typeof sinceOrSignal === "number" ? sinceOrSignal : undefined;
      const signal = typeof sinceOrSignal === "number" ? maybeSignal : sinceOrSignal;
      return client.get<JobLogEntry[]>(`/api/jobs/${encodeURIComponent(jobId)}/logs`, {
        query: since !== undefined ? { since } : undefined,
        signal,
      });
    },

    approveJob(
      jobId: string,
      payload: boolean | JobApprovePayload = true,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      const body: JobApprovePayload =
        typeof payload === "boolean" ? { approved: payload } : payload;
      return client.post<JobSnapshot>(
        `/api/jobs/${encodeURIComponent(jobId)}/approve`,
        body,
        { signal },
      );
    },

    cancelJob(jobId: string, signal?: AbortSignal): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
        undefined,
        { signal },
      );
    },

    submitJobInput(
      jobId: string,
      payload: JobInputPayload,
      signal?: AbortSignal,
    ): Promise<JobSnapshot> {
      return client.post<JobSnapshot>(
        `/api/jobs/${encodeURIComponent(jobId)}/input`,
        payload,
        { signal },
      );
    },
  };
}
