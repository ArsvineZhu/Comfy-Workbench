import type {
  DetailedControlField,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import type { ControlValue } from "@/api/history";

export type {
  DetailedControlField as WorkflowControlField,
  WorkflowSummary,
};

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
