import type { BatchItemSummary, BatchSummary } from "@comfy-workbench/protocol";
import type { WorkflowRunRequest } from "./workflow";

export type { BatchItemSummary, BatchSummary };

export type BatchItemStatus =
  | "queued"
  | "preparing"
  | "submitting"
  | "waiting"
  | "running"
  | "downloading"
  | "reconnecting"
  | "needs_review"
  | "completed"
  | "failed"
  | "cancelled";

export const STOPPED_BATCH_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export function isBatchItemCancellable(status: string): boolean {
  return !STOPPED_BATCH_STATUSES.has(status) && status !== "needs_review";
}

export interface BatchSceneRequest {
  sceneId: string;
  title: string;
  workflowName: string;
  body: WorkflowRunRequest;
}

export interface CreateBatchRequest {
  collectionId: string;
  instanceUrl?: string;
  requestId?: string;
  scenes: BatchSceneRequest[];
}
