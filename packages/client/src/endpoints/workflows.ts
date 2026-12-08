import type {
  CollectionSummary,
  JsonValue,
  WorkflowCompileRequest,
  WorkflowControlField,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createWorkflowsEndpoints(client: WorkbenchClient) {
  return {
    listWorkflows(signal?: AbortSignal): Promise<WorkflowSummary[]> {
      return client.get<WorkflowSummary[]>("/api/workflows", { signal });
    },

    getWorkflowSchema(name: string, signal?: AbortSignal): Promise<WorkflowControlField[]> {
      return client.get<WorkflowControlField[]>(
        `/api/workflows/${encodeURIComponent(name)}/schema`,
        { signal },
      );
    },

    compileWorkflow(
      name: string,
      payload: WorkflowCompileRequest,
      signal?: AbortSignal,
    ): Promise<JsonValue> {
      return client.post<JsonValue>(
        `/api/workflows/${encodeURIComponent(name)}/compile`,
        payload,
        { signal },
      );
    },

    listCollections(signal?: AbortSignal): Promise<CollectionSummary[]> {
      return client.get<CollectionSummary[]>("/api/studio/collections", { signal });
    },

    createCollection(payload: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
      return client.post<JsonValue>("/api/studio/collections", payload, { signal });
    },

    getCollection(id: string, signal?: AbortSignal): Promise<JsonValue> {
      return client.get<JsonValue>(`/api/studio/collections/${encodeURIComponent(id)}`, {
        signal,
      });
    },

    updateCollection(id: string, payload: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
      return client.put<JsonValue>(`/api/studio/collections/${encodeURIComponent(id)}`, payload, {
        signal,
      });
    },

    deleteCollection(id: string, signal?: AbortSignal): Promise<void> {
      return client.delete<void>(`/api/studio/collections/${encodeURIComponent(id)}`, { signal });
    },

    compileScene(
      collectionId: string,
      sceneId: string,
      signal?: AbortSignal,
    ): Promise<JsonValue> {
      return client.post<JsonValue>(
        `/api/studio/collections/${encodeURIComponent(collectionId)}/scenes/${encodeURIComponent(sceneId)}/compile`,
        undefined,
        { signal },
      );
    },

    listPresets(signal?: AbortSignal): Promise<JsonValue[]> {
      return client.get<JsonValue[]>("/api/studio/presets", { signal });
    },

    createPreset(payload: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
      return client.post<JsonValue>("/api/studio/presets", payload, { signal });
    },

    getPreset(id: string, signal?: AbortSignal): Promise<JsonValue> {
      return client.get<JsonValue>(`/api/studio/presets/${encodeURIComponent(id)}`, { signal });
    },

    updatePreset(id: string, payload: JsonValue, signal?: AbortSignal): Promise<JsonValue> {
      return client.put<JsonValue>(`/api/studio/presets/${encodeURIComponent(id)}`, payload, {
        signal,
      });
    },

    deletePreset(id: string, signal?: AbortSignal): Promise<void> {
      return client.delete<void>(`/api/studio/presets/${encodeURIComponent(id)}`, { signal });
    },
  };
}
