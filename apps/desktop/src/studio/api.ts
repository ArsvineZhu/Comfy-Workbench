import { request, uploadImage } from "@/api/http";
import type { CreateBatchRequest, StudioBatch } from "./contracts/batch";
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
  WorkflowRunRequest,
  WorkflowSchemaResponse,
  WorkflowSummary,
} from "./contracts/workflow";

export const studioApi = {
  listCollections: (q = "", limit = 200) =>
    request<{ items: CollectionSummary[] }>(`/api/studio/collections?q=${encodeURIComponent(q)}&limit=${limit}`),
  createCollection: (collection: PromptCollection) =>
    request<StoredCollectionResponse>("/api/studio/collections", {
      method: "POST",
      body: JSON.stringify({ collection }),
    }),
  getCollection: (id: string) =>
    request<StoredCollectionResponse>(`/api/studio/collections/${encodeURIComponent(id)}`),
  updateCollection: (id: string, collection: PromptCollection, expectedRevision?: string, keepalive = false) =>
    request<StoredCollectionResponse>(`/api/studio/collections/${encodeURIComponent(id)}`, {
      method: "PUT",
      keepalive,
      body: JSON.stringify(expectedRevision ? { collection, expectedRevision } : { collection }),
    }),
  deleteCollection: (id: string) =>
    request<{ ok: boolean }>(`/api/studio/collections/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  exportBundle: (presetIds: string[], collectionIds: string[]) =>
    request<CollectionBundle>("/api/studio/collections/export", {
      method: "POST",
      body: JSON.stringify({ presetIds, collectionIds }),
    }),
  importBundle: (bundle: CollectionBundle, collisions: "copy" | "skip") =>
    request<ImportBundleResult>("/api/studio/collections/import", {
      method: "POST",
      body: JSON.stringify({ bundle, collisions }),
    }),

  listPresets: (q = "", limit = 200) =>
    request<{ items: PresetSummary[] }>(`/api/studio/presets?q=${encodeURIComponent(q)}&limit=${limit}`),
  createPreset: (preset: PromptBasePreset) =>
    request<StoredPresetResponse>("/api/studio/presets", {
      method: "POST",
      body: JSON.stringify({ preset }),
    }),
  getPreset: (id: string) => request<StoredPresetResponse>(`/api/studio/presets/${encodeURIComponent(id)}`),
  updatePreset: (id: string, preset: PromptBasePreset, expectedRevision?: string) =>
    request<StoredPresetResponse>(`/api/studio/presets/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(expectedRevision ? { preset, expectedRevision } : { preset }),
    }),
  deletePreset: (id: string) =>
    request<{ ok: boolean }>(`/api/studio/presets/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listWorkflows: () => request<{ workflows: WorkflowSummary[] }>("/api/studio/workflows"),
  getWorkflowSchema: (name: string, instance = "") =>
    request<WorkflowSchemaResponse>(`/api/studio/workflows/${encodeURIComponent(name)}?${new URLSearchParams({ instance })}`),
  runWorkflow: (name: string, req: WorkflowRunRequest & { requestId: string; instanceUrl?: string }) =>
    request<StudioBatch>(`/api/studio/workflows/${encodeURIComponent(name)}/run`, {
      method: "POST",
      body: JSON.stringify(req),
    }),
  activeRun: (signal: AbortSignal) => request<{ batch: StudioBatch | null }>("/api/studio/batches/current", { signal }),
  getBatch: (id: string, signal: AbortSignal) =>
    request<StudioBatch>(`/api/studio/batches/${encodeURIComponent(id)}`, { signal }),
  listBatches: (signal?: AbortSignal) => request<{ batches: StudioBatch[] }>("/api/studio/batches", { signal }),
  createBatch: (batch: CreateBatchRequest) => request<StudioBatch>("/api/studio/batches", {
    method: "POST",
    body: JSON.stringify(batch),
  }),
  updateBatch: (id: string, action: "resume" | "cancel") =>
    request<StudioBatch>(`/api/studio/batches/${encodeURIComponent(id)}/${action}`, { method: "POST" }),

  listGalleryImages: (scope: "output" | "input", q = "", offset = 0, limit = 60, options?: { signal?: AbortSignal; refresh?: boolean; source?: "all" | "stored" | "remote"; instance?: string }) =>
    request<GalleryListResponse>(
      `/api/studio/media/images?${new URLSearchParams({ scope, q, offset: String(offset), limit: String(limit), source: options?.source ?? "all", instance: options?.instance ?? "", refresh: options?.refresh ? "1" : "0" })}`,
      { signal: options?.signal },
    ),
  listRecentReferenceImages: (scope: "output" | "input", source: "stored" | "remote", limit: number, instance = "") =>
    request<GalleryListResponse>(`/api/studio/media/images?${new URLSearchParams({ scope, source, instance, limit: String(limit) })}`, {
      signal: AbortSignal.timeout(source === "remote" ? 6000 : 8000),
    }),
  getImageMetadata: (
    scope: "output" | "input",
    path: string,
    { sha256, instance, signal }: { sha256?: string | null; instance?: string; signal?: AbortSignal } = {},
  ) => {
    const query = new URLSearchParams({ scope, path });
    if (sha256) query.set("sha256", sha256);
    if (instance) query.set("instance", instance);
    return request<ImageMetadataResponse>(`/api/studio/media/metadata?${query}`, { signal });
  },
  deleteGalleryImage: (scope: "output" | "input", path: string) =>
    request<{ ok: boolean }>(`/api/studio/media/file?scope=${scope}&path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    }),
  stageOutputToInput: (scope: "output" | "input", path: string, instance?: string, targetInstance?: string) =>
    request<StagedInputResponse>("/api/studio/media/stage-output", {
      method: "POST",
      body: JSON.stringify({ scope, path, instance, targetInstance }),
    }),
  stageAssetToInput: (sha256: string, targetInstance?: string) =>
    request<StagedInputResponse>("/api/studio/media/stage-output", {
      method: "POST",
      body: JSON.stringify({ sha256, targetInstance }),
    }),
  uploadInputImage: (file: File, instanceUrl?: string) =>
    uploadImage<StagedInputResponse>(`/api/studio/media/upload?${new URLSearchParams(instanceUrl ? { instance: instanceUrl } : {})}`, file),
  syncGalleryOutputs: (instance?: string) =>
    request<SyncGalleryOutputsResponse>("/api/studio/media/sync", {
      method: "POST",
      body: JSON.stringify({ instance }),
    }),
  listModels: (kind: "lora" | "checkpoint", q = "", refresh = false, instance = "") =>
    request<ModelCatalogResponse>(
      `/api/studio/media/models?${new URLSearchParams({ kind, q, instance, refresh: refresh ? "1" : "0" })}`,
    ),

  getLintRules: () => request<LintRulesDocument>("/api/studio/intelligence/lint-rules"),
  saveLintRules: (doc: LintRulesDocument) =>
    request<LintRulesDocument>("/api/studio/intelligence/lint-rules", {
      method: "PUT",
      body: JSON.stringify(doc),
    }),
  getCustomTags: () => request<CustomTagsResponse>("/api/studio/intelligence/custom-tags"),
  addWhitelistTag: (tag: string, category?: TagCategory, translation?: string) =>
    request<CustomTagsResponse>("/api/studio/intelligence/whitelist", {
      method: "POST",
      body: JSON.stringify({ tag, ...(category ? { category } : {}), ...(translation ? { translation } : {}) }),
    }),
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
