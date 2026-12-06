import type { ControlValue, RunParamsSnapshot } from "@/api/history";

export interface WorkflowSummary {
  name: string;
  title: string;
}

export interface WorkflowControlField {
  key: string;
  nodeId: string;
  inputName: string;
  label: string;
  labelEn?: string;
  group: string;
  scope: "collection" | "scene";
  kind: "image" | "boolean" | "combo" | "int" | "float" | "string";
  defaultValue: ControlValue;
  value: ControlValue;
  advanced: boolean;
  bindingKey?: string;
  enabledBy?: string | null;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
}

export interface WorkflowSchemaResponse {
  summary: WorkflowSummary;
  controls: WorkflowControlField[];
  state: Record<string, ControlValue>;
  updatedAt: string | null;
}

export interface WorkflowRunRequest {
  positive: string;
  negative: string;
  overrides?: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  randomSeed?: boolean;
  batchSize?: number;
  collectionId?: string | null;
  collectionTitle?: string | null;
  sceneId?: string | null;
  sceneTitle?: string | null;
  title?: string;
}

export interface WorkflowRunResponse {
  submissionId: string;
  promptId: string;
  number: number;
  seedUsed?: number;
  inputAssets?: Record<string, string>;
  params?: RunParamsSnapshot;
}
