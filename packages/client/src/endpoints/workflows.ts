import type {
  CollectionBundle,
  CollectionSummary,
  CompiledScenePrompt,
  CompiledWorkflow,
  DeleteResourceResponse,
  ImportBundleResult,
  PresetSummary,
  PromptBasePreset,
  PromptCollection,
  StoredCollection,
  StoredPreset,
  WorkflowCompileRequest,
  WorkflowSchema,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export interface UpdateCollectionOptions {
  expectedRevision?: string;
  keepalive?: boolean;
  signal?: AbortSignal;
}

export function createWorkflowsEndpoints(client: WorkbenchClient) {
  return {
    listWorkflows(signal?: AbortSignal): Promise<WorkflowSummary[]> {
      return client.get<WorkflowSummary[]>("/api/workflows", { signal });
    },

    getWorkflowSchema(
      name: string,
      instance?: string,
      signal?: AbortSignal,
    ): Promise<WorkflowSchema> {
      return client.get<WorkflowSchema>(
        `/api/workflows/${encodeURIComponent(name)}/schema`,
        { query: instance ? { instance } : undefined, signal },
      );
    },

    compileWorkflow(
      name: string,
      payload: WorkflowCompileRequest,
      signal?: AbortSignal,
    ): Promise<CompiledWorkflow> {
      return client.post<CompiledWorkflow>(
        `/api/workflows/${encodeURIComponent(name)}/compile`,
        payload,
        { signal },
      );
    },

    listCollections(signal?: AbortSignal): Promise<CollectionSummary[]> {
      return client.get<CollectionSummary[]>("/api/studio/collections", { signal });
    },

    createCollection(
      payload: PromptCollection,
      signal?: AbortSignal,
    ): Promise<StoredCollection> {
      return client.post<StoredCollection>("/api/studio/collections", payload, { signal });
    },

    getCollection(id: string, signal?: AbortSignal): Promise<StoredCollection> {
      return client.get<StoredCollection>(`/api/studio/collections/${encodeURIComponent(id)}`, {
        signal,
      });
    },

    updateCollection(
      id: string,
      payload: PromptCollection,
      options: UpdateCollectionOptions = {},
    ): Promise<StoredCollection> {
      const { expectedRevision, keepalive, signal } = options;
      return client.put<StoredCollection>(
        `/api/studio/collections/${encodeURIComponent(id)}`,
        payload,
        {
          query: expectedRevision ? { expectedRevision } : undefined,
          keepalive,
          signal,
        },
      );
    },

    deleteCollection(id: string, signal?: AbortSignal): Promise<DeleteResourceResponse> {
      return client.delete<DeleteResourceResponse>(
        `/api/studio/collections/${encodeURIComponent(id)}`,
        { signal },
      );
    },

    exportCollections(
      presetIds: string[],
      collectionIds: string[],
      signal?: AbortSignal,
    ): Promise<CollectionBundle> {
      return client.post<CollectionBundle>(
        "/api/studio/collections/export",
        { presetIds, collectionIds },
        { signal },
      );
    },

    importCollections(
      bundle: CollectionBundle,
      collisions: "copy" | "skip",
      signal?: AbortSignal,
    ): Promise<ImportBundleResult> {
      return client.post<ImportBundleResult>(
        "/api/studio/collections/import",
        { bundle, collisions },
        { signal },
      );
    },

    compileScene(
      collectionId: string,
      sceneId: string,
      signal?: AbortSignal,
    ): Promise<CompiledScenePrompt> {
      return client.post<CompiledScenePrompt>(
        `/api/studio/collections/${encodeURIComponent(collectionId)}/scenes/${encodeURIComponent(sceneId)}/compile`,
        undefined,
        { signal },
      );
    },

    listPresets(signal?: AbortSignal): Promise<PresetSummary[]> {
      return client.get<PresetSummary[]>("/api/studio/presets", { signal });
    },

    createPreset(payload: PromptBasePreset, signal?: AbortSignal): Promise<StoredPreset> {
      return client.post<StoredPreset>("/api/studio/presets", payload, { signal });
    },

    getPreset(id: string, signal?: AbortSignal): Promise<StoredPreset> {
      return client.get<StoredPreset>(`/api/studio/presets/${encodeURIComponent(id)}`, { signal });
    },

    updatePreset(
      id: string,
      payload: PromptBasePreset,
      expectedRevision?: string,
      signal?: AbortSignal,
    ): Promise<StoredPreset> {
      return client.put<StoredPreset>(`/api/studio/presets/${encodeURIComponent(id)}`, payload, {
        query: expectedRevision ? { expectedRevision } : undefined,
        signal,
      });
    },

    deletePreset(id: string, signal?: AbortSignal): Promise<DeleteResourceResponse> {
      return client.delete<DeleteResourceResponse>(
        `/api/studio/presets/${encodeURIComponent(id)}`,
        { signal },
      );
    },
  };
}
