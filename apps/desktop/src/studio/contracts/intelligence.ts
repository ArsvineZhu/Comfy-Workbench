import type {
  CustomTagsResponse,
  LintRule,
  LintRulesDocument,
  LlmConnectionTestResponse,
  LlmSettingsView,
  SceneToTagsResponse,
  UpdateLlmSettingsPayload,
} from "@comfy-workbench/protocol";

export type TagCategory = "General" | "Artist" | "Copyright" | "Character" | "Meta" | "Unknown";

export type {
  CustomTagsResponse,
  LintRule,
  LintRulesDocument,
  LlmConnectionTestResponse,
  LlmSettingsView,
  SceneToTagsResponse,
  UpdateLlmSettingsPayload,
};
