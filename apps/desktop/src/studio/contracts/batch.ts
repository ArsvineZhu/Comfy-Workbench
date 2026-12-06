import type { WorkflowRunRequest } from "./workflow";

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

export interface BatchItem {
  sceneId: string;
  title: string;
  submissionId: string | null;
  promptId: string | null;
  status: BatchItemStatus;
  error: string | null;
  expectedOutputs: number;
  archivedOutputs: number;
  canCancel: boolean;
  cancelRequested: boolean;
}

export interface StudioBatch {
  id: string;
  collectionId: string;
  title: string;
  instanceName: string;
  instanceUrl: string;
  createdAt: string;
  updatedAt: string;
  items: BatchItem[];
}
