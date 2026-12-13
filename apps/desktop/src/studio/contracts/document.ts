import type {
  CollectionBundle,
  CollectionShared,
  CollectionSummary,
  ImportBundleResult,
  ItemOrigin,
  PresetSummary,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  SceneFolder,
  SceneOverride,
  SceneWorkflowState,
  StoredPreset,
  TagSection,
  TagToken,
  WardrobeMode,
} from "@comfy-workbench/protocol";
import type { ControlValue } from "@/lib/runOutputs";

export type {
  CollectionBundle,
  CollectionShared,
  CollectionSummary,
  ImportBundleResult,
  ItemOrigin,
  PresetSummary,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  SceneFolder,
  SceneOverride,
  SceneWorkflowState,
  StoredPreset as StoredPresetResponse,
  TagSection,
  TagToken,
  WardrobeMode,
};

export interface StudioInboundDraft {
  id: string;
  title: string;
  positive: string;
  negative: string;
  workflowName?: string | null;
  overrides?: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  seedUsed?: number;
  batchSize?: number;
  collectionId?: string | null;
  sceneId?: string | null;
  source: "vision" | "history" | "gallery";
}
