import type {
  LlmConnectionTestResponse,
  LlmSettingsView,
  SceneToTagsPayload,
  SceneToTagsResponse,
  UpdateLlmSettingsPayload,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createStudioIntelligenceEndpoints(client: WorkbenchClient) {
  return {
    getLlmSettings(signal?: AbortSignal): Promise<LlmSettingsView> {
      return client.get<LlmSettingsView>("/api/studio/intelligence/llm-settings", { signal });
    },

    saveLlmSettings(
      patch: UpdateLlmSettingsPayload,
      signal?: AbortSignal,
    ): Promise<LlmSettingsView> {
      return client.put<LlmSettingsView>("/api/studio/intelligence/llm-settings", patch, {
        signal,
      });
    },

    testLlmConnection(signal?: AbortSignal): Promise<LlmConnectionTestResponse> {
      return client.post<LlmConnectionTestResponse>(
        "/api/studio/intelligence/llm-settings/test",
        {},
        { signal },
      );
    },

    sceneToTags(
      payload: SceneToTagsPayload,
      signal?: AbortSignal,
    ): Promise<SceneToTagsResponse> {
      return client.post<SceneToTagsResponse>("/api/studio/intelligence/scene-to-tags", payload, {
        signal,
      });
    },
  };
}
