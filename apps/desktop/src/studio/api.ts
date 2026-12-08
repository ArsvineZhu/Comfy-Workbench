import type {
  BatchSummary,
  CollectionSummary as ProtocolCollectionSummary,
  JsonValue,
  WorkflowControlField as ProtocolWorkflowControlField,
  WorkflowSummary as ProtocolWorkflowSummary,
} from "@comfy-workbench/protocol";
import type { BatchActionResponse } from "@comfy-workbench/client";
import { request, uploadImage, workbenchApi } from "@/api/http";
import type { BatchItemStatus, CreateBatchRequest, StudioBatch } from "./contracts/batch";
import type {
  CollectionBundle,
  CollectionSummary,
  ImportBundleResult,
  PresetSummary,
  PromptBasePreset,
  PromptCollection,
  StoredCollectionResponse,
  StoredPresetResponse,
} from "./contracts/document";
import type {
  CustomTagsResponse,
  LintRulesDocument,
  LlmSettingsPatch,
  LlmSettingsPublic,
  LlmTestResult,
  SceneToTagsResponse,
  TagCategory,
} from "./contracts/intelligence";
import type {
  GalleryListResponse,
  ImageMetadataResponse,
  ModelCatalogResponse,
  StagedInputResponse,
  SyncGalleryOutputsResponse,
} from "./contracts/media";
import type {
  WorkflowControlField,
  WorkflowRunRequest,
  WorkflowSchemaResponse,
  WorkflowSummary,
} from "./contracts/workflow";
import {
  adaptGalleryListResponse,
  adaptImageMetadataResponse,
  adaptModelCatalogResponse,
  adaptStagedInputResponse,
  adaptSyncGalleryResponse,
} from "./mediaAdapters";

const MAX_KEEPALIVE_BYTES = 48 * 1024;

type RawControlField = Partial<WorkflowControlField> &
  Partial<ProtocolWorkflowControlField> & { key: string; label: string; group: string };

function adaptCollectionSummary(item: ProtocolCollectionSummary): CollectionSummary {
  return {
    id: item.id,
    title: item.title,
    sceneCount: item.sceneCount,
    workflowName: item.workflowName ?? null,
    characterLora: item.characterLora ?? null,
    revision: item.revision,
    updatedAt: item.updatedAt,
  };
}

function normalizeBatchItemStatus(raw: string): BatchItemStatus {
  if (raw === "succeeded") return "completed";
  if (raw === "interrupted") return "cancelled";
  return raw as BatchItemStatus;
}

function adaptBatch(batch: BatchSummary): StudioBatch {
  return {
    id: batch.id,
    collectionId: batch.collectionId,
    title: batch.title,
    instanceUrl: "",
    instanceName: batch.instanceName,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
    items: batch.items.map((item) => {
      const status = normalizeBatchItemStatus(item.status);
      return {
        sceneId: item.sceneId,
        title: item.title,
        submissionId: item.id,
        promptId: item.id,
        status,
        expectedOutputs: 0,
        archivedOutputs: item.archived ? 1 : 0,
        error: item.error || null,
        canCancel: !["completed", "failed", "cancelled"].includes(status),
        cancelRequested: false,
      };
    }),
  };
}

function isBatchSummary(value: unknown): value is BatchSummary {
  return (
    value !== null &&
    typeof value === "object" &&
    "id" in value &&
    "items" in value &&
    Array.isArray((value as { items: unknown }).items)
  );
}

function adaptWorkflowSummary(item: ProtocolWorkflowSummary): WorkflowSummary {
  return {
    name: item.name,
    title: item.title,
  };
}

function adaptControlField(item: RawControlField): WorkflowControlField {
  const [fallbackNode = "", fallbackInput = ""] = item.key.split(":");
  const rawKind = item.kind ?? item.controlType ?? "string";
  const defaultValue = (item.defaultValue ?? item.value ?? "") as WorkflowControlField["defaultValue"];
  const value = (item.value ?? defaultValue) as WorkflowControlField["value"];
  return {
    key: item.key,
    nodeId: item.nodeId ?? fallbackNode,
    inputName: item.inputName ?? fallbackInput,
    label: item.label,
    labelEn: item.labelEn,
    group: item.group,
    scope: item.scope === "collection" ? "collection" : "scene",
    kind: rawKind as WorkflowControlField["kind"],
    defaultValue,
    value,
    min: item.min ?? undefined,
    max: item.max ?? undefined,
    step: item.step ?? undefined,
    options: item.options?.map(String),
    advanced: item.advanced ?? item.group.toLowerCase().includes("advanced"),
    bindingKey: item.bindingKey ?? undefined,
    enabledBy: item.enabledBy,
  };
}

export const studioApi = {
  listCollections: async (q = "", limit = 200): Promise<{ items: CollectionSummary[] }> => {
    const raw = await workbenchApi.workflows.listCollections();
    const needle = q.trim().toLowerCase();
    const filtered = needle
      ? raw.filter((item) => item.title.toLowerCase().includes(needle))
      : raw;
    return { items: filtered.slice(0, limit).map(adaptCollectionSummary) };
  },

  createCollection: (collection: PromptCollection) =>
    workbenchApi.workflows.createCollection(
      collection as unknown as JsonValue,
    ) as unknown as Promise<StoredCollectionResponse>,

  getCollection: (id: string) =>
    workbenchApi.workflows.getCollection(id) as unknown as Promise<StoredCollectionResponse>,

  updateCollection: (
    id: string,
    collection: PromptCollection,
    expectedRevision?: string,
    keepalive = false,
  ) => {
    const serialized = JSON.stringify(collection);
    const safeKeepalive = keepalive && serialized.length <= MAX_KEEPALIVE_BYTES;
    return workbenchApi.workflows.updateCollection(id, collection as unknown as JsonValue, {
      expectedRevision,
      keepalive: safeKeepalive,
    }) as unknown as Promise<StoredCollectionResponse>;
  },

  deleteCollection: async (id: string) => {
    await workbenchApi.workflows.deleteCollection(id);
    return { ok: true };
  },

  exportBundle: (presetIds: string[], collectionIds: string[]) =>
    workbenchApi.workflows.exportCollections(
      presetIds,
      collectionIds,
    ) as unknown as Promise<CollectionBundle>,

  importBundle: (bundle: CollectionBundle, collisions: "copy" | "skip") =>
    workbenchApi.workflows.importCollections(
      bundle as unknown as JsonValue,
      collisions,
    ) as unknown as Promise<ImportBundleResult>,

  listPresets: async (q = "", limit = 200): Promise<{ items: PresetSummary[] }> => {
    const raw = (await workbenchApi.workflows.listPresets()) as unknown as PresetSummary[];
    const needle = q.trim().toLowerCase();
    const filtered = needle ? raw.filter((item) => item.title.toLowerCase().includes(needle)) : raw;
    return { items: filtered.slice(0, limit) };
  },

  createPreset: (preset: PromptBasePreset) =>
    workbenchApi.workflows.createPreset(
      preset as unknown as JsonValue,
    ) as unknown as Promise<StoredPresetResponse>,

  getPreset: (id: string) =>
    workbenchApi.workflows.getPreset(id) as unknown as Promise<StoredPresetResponse>,

  updatePreset: (id: string, preset: PromptBasePreset, expectedRevision?: string) =>
    workbenchApi.workflows.updatePreset(
      id,
      preset as unknown as JsonValue,
      expectedRevision,
    ) as unknown as Promise<StoredPresetResponse>,

  deletePreset: async (id: string) => {
    await workbenchApi.workflows.deletePreset(id);
    return { ok: true };
  },

  listWorkflows: async (): Promise<{ workflows: WorkflowSummary[] }> => {
    const items = await workbenchApi.workflows.listWorkflows();
    return { workflows: items.map(adaptWorkflowSummary) };
  },

  getWorkflowSchema: async (name: string, instance = ""): Promise<WorkflowSchemaResponse> => {
    const raw = await request<
      | (Omit<WorkflowSchemaResponse, "controls"> & { controls?: RawControlField[] })
      | RawControlField[]
    >(`/api/workflows/${encodeURIComponent(name)}/schema${instance ? `?instance=${encodeURIComponent(instance)}` : ""}`);
    if (Array.isArray(raw)) {
      return {
        summary: { name, title: name },
        controls: raw.map(adaptControlField),
        state: {},
        updatedAt: null,
      };
    }
    return {
      summary: raw.summary ?? { name, title: name },
      controls: (raw.controls ?? []).map(adaptControlField),
      state: raw.state ?? {},
      updatedAt: raw.updatedAt ?? null,
    };
  },

  runWorkflow: async (
    name: string,
    req: WorkflowRunRequest & { requestId: string; instanceUrl?: string },
  ): Promise<StudioBatch> => {
    const raw = await request<BatchActionResponse & Partial<BatchSummary>>(
      "/api/studio/generation/submit",
      {
        method: "POST",
        body: JSON.stringify({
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
        }),
      },
    );
    return adaptBatch((raw.batch ?? raw) as BatchSummary);
  },

  activeRun: async (signal: AbortSignal): Promise<{ batch: StudioBatch | null }> => {
    const current = await workbenchApi.generation.getCurrentBatch(signal);
    return { batch: current ? adaptBatch(current) : null };
  },

  getBatch: async (id: string, signal: AbortSignal): Promise<StudioBatch> => {
    const batch = await workbenchApi.generation.getBatch(id, signal);
    return adaptBatch(batch);
  },

  listBatches: async (signal?: AbortSignal): Promise<{ batches: StudioBatch[] }> => {
    const items = await workbenchApi.generation.listBatches(signal);
    return { batches: items.map(adaptBatch) };
  },

  createBatch: async (batch: CreateBatchRequest): Promise<StudioBatch> => {
    const raw = await request<BatchActionResponse & Partial<BatchSummary>>(
      "/api/studio/batches/submit",
      {
        method: "POST",
        body: JSON.stringify({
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
        }),
      },
    );
    return adaptBatch((raw.batch ?? raw) as BatchSummary);
  },

  updateBatch: async (id: string, action: "resume" | "cancel"): Promise<StudioBatch> => {
    const raw =
      action === "cancel"
        ? await workbenchApi.generation.cancelBatch(id)
        : await workbenchApi.generation.resumeBatch(id);
    const direct = raw && typeof raw === "object" && "batch" in raw && isBatchSummary(raw.batch)
      ? raw.batch
      : isBatchSummary(raw)
        ? raw
        : null;
    const summary = direct ?? (await workbenchApi.generation.getBatch(id));
    return adaptBatch(summary);
  },

  listGalleryImages: async (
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
  ): Promise<GalleryListResponse> => {
    const raw = await workbenchApi.studioMedia.listImages(
      { scope, q, offset, limit, source: options?.source, instance: options?.instance, refresh: options?.refresh },
      options?.signal,
    );
    return adaptGalleryListResponse(raw, scope);
  },

  listRecentReferenceImages: async (
    scope: "output" | "input",
    source: "stored" | "remote",
    limit: number,
    instance = "",
  ): Promise<GalleryListResponse> => {
    const raw = await workbenchApi.studioMedia.listImages(
      { scope, source, instance, limit },
      AbortSignal.timeout(source === "remote" ? 6000 : 8000),
    );
    return adaptGalleryListResponse(raw, scope);
  },

  getImageMetadata: async (
    scope: "output" | "input",
    path: string,
    { sha256, instance, signal }: { sha256?: string | null; instance?: string; signal?: AbortSignal } = {},
  ): Promise<ImageMetadataResponse> => {
    const raw = await workbenchApi.studioMedia.getMetadata(
      { scope, path, sha256, instance },
      signal,
    );
    return adaptImageMetadataResponse(raw, scope, path, sha256);
  },

  deleteGalleryImage: (scope: "output" | "input", path: string) =>
    workbenchApi.studioMedia.deleteFile(scope, path),

  stageOutputToInput: async (
    scope: "output" | "input",
    path: string,
    instance?: string,
    targetInstance?: string,
  ): Promise<StagedInputResponse> => {
    const raw = await workbenchApi.studioMedia.stageOutput({
      scope,
      path,
      instance: instance ?? null,
      targetInstance: targetInstance ?? null,
    });
    return adaptStagedInputResponse(raw);
  },

  stageAssetToInput: async (
    sha256: string,
    targetInstance?: string,
  ): Promise<StagedInputResponse> => {
    const raw = await workbenchApi.studioMedia.stageOutput({
      sha256,
      targetInstance: targetInstance ?? null,
    });
    return adaptStagedInputResponse(raw);
  },

  uploadInputImage: async (file: File, instanceUrl?: string): Promise<StagedInputResponse> => {
    const raw = await uploadImage<JsonValue>(
      `/api/studio/media/upload${instanceUrl ? `?instance=${encodeURIComponent(instanceUrl)}` : ""}`,
      file,
    );
    return adaptStagedInputResponse(raw);
  },

  syncGalleryOutputs: async (instance?: string): Promise<SyncGalleryOutputsResponse> => {
    const raw = await workbenchApi.studioMedia.sync(instance);
    return adaptSyncGalleryResponse(raw);
  },

  listModels: async (
    kind: "lora" | "checkpoint",
    q = "",
    refresh = false,
    instance = "",
  ): Promise<ModelCatalogResponse> => {
    const raw = await workbenchApi.studioMedia.listModels({ kind, q, refresh, instance });
    return adaptModelCatalogResponse(raw, kind);
  },

  getLintRules: () =>
    workbenchApi.dictionary.getLintRules() as unknown as Promise<LintRulesDocument>,

  saveLintRules: (doc: LintRulesDocument) =>
    workbenchApi.dictionary.updateLintRules(
      doc as unknown as JsonValue,
    ) as unknown as Promise<LintRulesDocument>,

  getCustomTags: async (): Promise<CustomTagsResponse> => ({
    directory: "",
    revision: "server",
    files: [],
    entries: [],
  }),

  addWhitelistTag: async (
    tag: string,
    _category?: TagCategory,
    _translation?: string,
  ): Promise<CustomTagsResponse> => {
    await workbenchApi.dictionary.addWhitelistTag(tag);
    return { directory: "", revision: String(Date.now()), files: [], entries: [] };
  },

  getLlmSettings: () => request<LlmSettingsPublic>("/api/studio/intelligence/llm-settings"),
  saveLlmSettings: (patch: LlmSettingsPatch) =>
    request<LlmSettingsPublic>("/api/studio/intelligence/llm-settings", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),
  testLlmConnection: () =>
    request<LlmTestResult>("/api/studio/intelligence/llm-settings/test", {
      method: "POST",
      body: "{}",
    }),
  sceneToTags: (description: string, includeSensitive = false, useLlm = true) =>
    request<SceneToTagsResponse>("/api/studio/intelligence/scene-to-tags", {
      method: "POST",
      body: JSON.stringify({ description, includeSensitive, useLlm }),
    }),
};
