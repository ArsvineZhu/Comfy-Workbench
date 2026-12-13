import type {
  BatchSummary,
  DetailedControlField as WorkflowControlField,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";
import type { Translate } from "@/i18n/catalog";
import type { ControlValue } from "@/lib/runOutputs";
import type { PromptBasePreset, PromptCollection, PromptScene } from "@/studio/contracts/document";
import { compileCollectionScene } from "@/studio/document/compile";
import { resolveEffectiveWorkflowValues } from "./workflowState";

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

export async function updateBatchStatus(
  id: string,
  action: "resume" | "cancel",
): Promise<BatchSummary> {
  if (action === "cancel") {
    await workbenchApi.generation.cancelBatch(id);
    return workbenchApi.generation.getBatch(id);
  }
  return (await workbenchApi.generation.resumeBatch(id)).batch;
}

export type WorkflowRunPrompt = Pick<WorkflowRunRequest,
  "positive" | "negative" | "collectionId" | "collectionTitle" | "sceneId" | "sceneTitle" | "title">;

export function resolveWorkflowName(
  workflows: readonly WorkflowSummary[],
  collection: PromptCollection | null,
  scene: PromptScene | null,
): string {
  const first = workflows[0]?.name ?? "";
  const preferred = scene?.workflow?.workflowName || collection?.workflowName || first;
  return workflows.length === 0 || workflows.some((workflow) => workflow.name === preferred) ? preferred : first;
}

export function buildWorkflowRunRequest(
  prompt: WorkflowRunPrompt,
  controls: readonly WorkflowControlField[],
  collection: PromptCollection | null,
  scene: PromptScene | null,
): WorkflowRunRequest {
  const effective = resolveEffectiveWorkflowValues(controls, collection, scene);
  return {
    ...prompt,
    overrides: effective.values,
    inputAssets: effective.inputAssets,
    randomSeed: effective.randomSeed,
    batchSize: effective.batchSize,
    collectionId: prompt.collectionId ?? null,
    collectionTitle: prompt.collectionTitle ?? null,
    sceneId: prompt.sceneId ?? scene?.id ?? null,
    sceneTitle: prompt.sceneTitle ?? null,
  };
}

export async function buildBatchScenes(
  collection: PromptCollection,
  preset: PromptBasePreset | null,
  scenes: readonly PromptScene[],
  workflows: readonly WorkflowSummary[],
  getControls: (name: string) => Promise<WorkflowControlField[]>,
  t: Translate,
): Promise<BatchSceneRequest[]> {
  const entries: BatchSceneRequest[] = [];
  const controlsByWorkflow = new Map<string, WorkflowControlField[]>();
  for (const scene of scenes) {
    const workflowName = resolveWorkflowName(workflows, collection, scene);
    if (!workflowName) throw new Error(t("studio.batchMissingWorkflow", { scene: scene.title }));
    let controls = controlsByWorkflow.get(workflowName);
    if (!controls) {
      controls = await getControls(workflowName);
      controlsByWorkflow.set(workflowName, controls);
    }
    const { positive, negative } = compileCollectionScene(collection, preset, scene, t);
    entries.push({
      sceneId: scene.id,
      title: scene.title,
      workflowName,
      body: buildWorkflowRunRequest({
        positive,
        negative,
        collectionId: collection.id,
        collectionTitle: collection.title,
        sceneId: scene.id,
        sceneTitle: scene.title,
        title: `${collection.title} · ${scene.title}`,
      }, controls, collection, scene),
    });
  }
  return entries;
}
