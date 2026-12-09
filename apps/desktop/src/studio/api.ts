import type {
  BatchSummary,
  CollectionBundle,
  CollectionSummary,
  CustomTagsResponse,
  ImportBundleResult,
  LintRulesDocument,
  LlmConnectionTestResponse,
  LlmSettingsView,
  PresetSummary,
  PromptBasePreset,
  PromptCollection,
  SceneToTagsResponse,
  StageOutputResponse,
  StoredCollection,
  StoredPreset,
  StudioMediaListResponse,
  StudioMediaMetadataResponse,
  StudioMediaModelsResponse,
  SyncMediaResponse,
  UpdateLlmSettingsPayload,
  UploadMediaResponse,
  WorkflowSchema,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import { workbenchApi } from "@/api/http";
import type { CreateBatchRequest } from "./contracts/batch";
import type { TagCategory } from "./contracts/intelligence";
import type { WorkflowRunRequest } from "./contracts/workflow";

const MAX_KEEPALIVE_BYTES = 48 * 1024;

export const studioApi = {
  listCollections: async (q = "", limit = 200): Promise<{ items: CollectionSummary[] }> => {
    const raw = await workbenchApi.workflows.listCollections();
    const needle = q.trim().toLowerCase();
    const filtered = needle
      ? raw.filter((item) => item.title.toLowerCase().includes(needle))
      : raw;
    return { items: filtered.slice(0, limit) };
  },

  createCollection: (collection: PromptCollection): Promise<StoredCollection> =>
    workbenchApi.workflows.createCollection(collection),

  getCollection: (id: string): Promise<StoredCollection> =>
    workbenchApi.workflows.getCollection(id),

  updateCollection: (
    id: string,
    collection: PromptCollection,
    expectedRevision?: string,
    keepalive = false,
  ): Promise<StoredCollection> => {
    const serialized = JSON.stringify(collection);
    const safeKeepalive = keepalive && serialized.length <= MAX_KEEPALIVE_BYTES;
    return workbenchApi.workflows.updateCollection(id, collection, {
      expectedRevision,
      keepalive: safeKeepalive,
    });
  },

  deleteCollection: (id: string) => workbenchApi.workflows.deleteCollection(id),

  exportBundle: (presetIds: string[], collectionIds: string[]): Promise<CollectionBundle> =>
    workbenchApi.workflows.exportCollections(presetIds, collectionIds),

  importBundle: (
    bundle: CollectionBundle,
    collisions: "copy" | "skip",
  ): Promise<ImportBundleResult> =>
    workbenchApi.workflows.importCollections(bundle, collisions),

  listPresets: async (q = "", limit = 200): Promise<{ items: PresetSummary[] }> => {
    const raw = await workbenchApi.workflows.listPresets();
    const needle = q.trim().toLowerCase();
    const filtered = needle ? raw.filter((item) => item.title.toLowerCase().includes(needle)) : raw;
    return { items: filtered.slice(0, limit) };
  },

  createPreset: (preset: PromptBasePreset): Promise<StoredPreset> =>
    workbenchApi.workflows.createPreset(preset),

  getPreset: (id: string): Promise<StoredPreset> =>
    workbenchApi.workflows.getPreset(id),

  updatePreset: (
    id: string,
    preset: PromptBasePreset,
    expectedRevision?: string,
  ): Promise<StoredPreset> =>
    workbenchApi.workflows.updatePreset(id, preset, expectedRevision),

  deletePreset: (id: string) => workbenchApi.workflows.deletePreset(id),

  listWorkflows: async (): Promise<{ workflows: WorkflowSummary[] }> => ({
    workflows: await workbenchApi.workflows.listWorkflows(),
  }),

  getWorkflowSchema: (name: string, instance = ""): Promise<WorkflowSchema> =>
    workbenchApi.workflows.getWorkflowSchema(name, instance || undefined),

  runWorkflow: async (
    name: string,
    req: WorkflowRunRequest & { requestId: string; instanceUrl?: string },
  ): Promise<BatchSummary> => {
    const res = await workbenchApi.generation.submitGeneration({
      requestId: req.requestId,
      workflowName: name,
      title: req.title,
      collectionId: req.collectionId ?? undefined,
      sceneId: req.sceneId ?? undefined,
      positive: req.positive,
      negative: req.negative,
      overrides: req.overrides ?? {},
      inputAssets: req.inputAssets ?? {},
      randomSeed: req.randomSeed ?? true,
      batchSize: req.batchSize ?? 1,
      instanceUrl: req.instanceUrl,
    });
    return res.batch;
  },

  activeRun: async (signal: AbortSignal): Promise<{ batch: BatchSummary | null }> => ({
    batch: await workbenchApi.generation.getCurrentBatch(signal),
  }),

  getBatch: (id: string, signal: AbortSignal): Promise<BatchSummary> =>
    workbenchApi.generation.getBatch(id, signal),

  listBatches: async (signal?: AbortSignal): Promise<{ batches: BatchSummary[] }> => ({
    batches: await workbenchApi.generation.listBatches(signal),
  }),

  createBatch: async (batch: CreateBatchRequest): Promise<BatchSummary> => {
    const res = await workbenchApi.generation.submitBatch({
      requestId: batch.requestId,
      collectionId: batch.collectionId,
      title: batch.collectionId,
      instanceUrl: batch.instanceUrl,
      scenes: batch.scenes.map((scene) => ({
        sceneId: scene.sceneId,
        title: scene.title,
        workflowName: scene.workflowName,
        positive: scene.body.positive,
        negative: scene.body.negative,
        overrides: scene.body.overrides ?? {},
        inputAssets: scene.body.inputAssets ?? {},
        randomSeed: scene.body.randomSeed ?? true,
        batchSize: scene.body.batchSize ?? 1,
      })),
    });
    return res.batch;
  },

  updateBatch: async (id: string, action: "resume" | "cancel"): Promise<BatchSummary> => {
    if (action === "cancel") {
      await workbenchApi.generation.cancelBatch(id);
      return workbenchApi.generation.getBatch(id);
    }
    const res = await workbenchApi.generation.resumeBatch(id);
    return res.batch;
  },

  listGalleryImages: (
    scope: "output" | "input",
    q = "",
    offset = 0,
    limit = 60,
    options?: {
      signal?: AbortSignal;
      refresh?: boolean;
      source?: "all" | "stored" | "remote";
      instance?: string;
    },
  ): Promise<StudioMediaListResponse> =>
    workbenchApi.studioMedia.listImages(
      {
        scope,
        q,
        offset,
        limit,
        source: options?.source,
        instance: options?.instance,
        refresh: options?.refresh,
      },
      options?.signal,
    ),

  listRecentReferenceImages: (
    scope: "output" | "input",
    source: "stored" | "remote",
    limit: number,
    instance = "",
  ): Promise<StudioMediaListResponse> =>
    workbenchApi.studioMedia.listImages(
      { scope, source, instance, limit },
      AbortSignal.timeout(source === "remote" ? 6000 : 8000),
    ),

  getImageMetadata: (
    scope: "output" | "input",
    path: string,
    { sha256, instance, signal }: { sha256?: string | null; instance?: string; signal?: AbortSignal } = {},
  ): Promise<StudioMediaMetadataResponse> =>
    workbenchApi.studioMedia.getMetadata({ scope, path, sha256, instance }, signal),

  deleteGalleryImage: (params: { scope?: "output" | "input"; path?: string; sha256?: string }) =>
    workbenchApi.studioMedia.deleteFile(params),

  stageOutputToInput: (
    scope: "output" | "input",
    path: string,
    instance?: string,
    targetInstance?: string,
  ): Promise<StageOutputResponse> =>
    workbenchApi.studioMedia.stageOutput({
      scope,
      path,
      instance: instance ?? undefined,
      targetInstance: targetInstance ?? undefined,
    }),

  stageAssetToInput: (sha256: string, targetInstance?: string): Promise<StageOutputResponse> =>
    workbenchApi.studioMedia.stageOutput({
      sha256,
      targetInstance: targetInstance ?? undefined,
    }),

  uploadInputImage: (file: File, instanceUrl?: string): Promise<UploadMediaResponse> =>
    workbenchApi.studioMedia.upload(file, file.type || "application/octet-stream", instanceUrl),

  syncGalleryOutputs: (instance?: string): Promise<SyncMediaResponse> =>
    workbenchApi.studioMedia.sync(instance),

  listModels: (
    kind: "lora" | "checkpoint",
    q = "",
    refresh = false,
    instance = "",
  ): Promise<StudioMediaModelsResponse> =>
    workbenchApi.studioMedia.listModels({ kind, q, refresh, instance }),

  getLintRules: (): Promise<LintRulesDocument> =>
    workbenchApi.dictionary.getLintRules(),

  saveLintRules: (doc: LintRulesDocument): Promise<LintRulesDocument> =>
    workbenchApi.dictionary.updateLintRules(doc),

  getCustomTags: (): Promise<CustomTagsResponse> =>
    workbenchApi.dictionary.getCustomTags(),

  addWhitelistTag: async (
    tag: string,
    category?: TagCategory,
    translation?: string,
  ): Promise<CustomTagsResponse> => {
    await workbenchApi.dictionary.addWhitelistTag({ tag, category, translation });
    return workbenchApi.dictionary.getCustomTags();
  },

  getLlmSettings: (): Promise<LlmSettingsView> =>
    workbenchApi.studioIntelligence.getLlmSettings(),

  saveLlmSettings: (patch: UpdateLlmSettingsPayload): Promise<LlmSettingsView> =>
    workbenchApi.studioIntelligence.saveLlmSettings(patch),

  testLlmConnection: (): Promise<LlmConnectionTestResponse> =>
    workbenchApi.studioIntelligence.testLlmConnection(),

  sceneToTags: (
    description: string,
    includeSensitive = false,
    useLlm = true,
  ): Promise<SceneToTagsResponse> =>
    workbenchApi.studioIntelligence.sceneToTags({ description, includeSensitive, useLlm }),
};
