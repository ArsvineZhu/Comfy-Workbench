import type { ControlValue } from "@/api/history";

export type ItemOrigin =
  | { kind: "manual" }
  | { kind: "search"; provider: string; query?: string; externalId?: string }
  | { kind: "model-trigger"; modelName: string; relativePath?: string }
  | { kind: "import"; source: string; field?: string };

export interface TagToken {
  id: string;
  raw: string;
  enabled: boolean;
  redacted?: boolean;
  origin?: ItemOrigin;
}

interface ModelSlot {
  name: string;
  strength: number;
}

interface ModelBinding {
  checkpoint?: string | null;
  characterLora?: ModelSlot | null;
  styleLora?: ModelSlot | null;
}

export interface CollectionShared {
  triggers: TagToken[];
  style: TagToken[];
  character: TagToken[];
  wardrobe: TagToken[];
  negative: TagToken[];
}

export interface TagSection {
  id: string;
  title: string;
  enabled: boolean;
  tokens: TagToken[];
}

export type WardrobeMode = "inherit" | "patch" | "replace";

export interface SceneOverride {
  wardrobeMode: WardrobeMode;
  wardrobeTokens: TagToken[];
  suppressedTokenIds: string[];
}

export interface SceneWorkflowState {
  workflowName?: string | null;
  overrides: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  randomSeed?: boolean;
  batchSize?: number;
}

export interface PromptScene {
  id: string;
  title: string;
  note?: string;
  folderId?: string | null;
  labels?: string[];
  sections: TagSection[];
  override: SceneOverride;
  negative: TagToken[];
  workflow?: SceneWorkflowState;
  updatedAt: string;
}

export interface SceneFolder {
  id: string;
  title: string;
}

export interface PromptCollection {
  kind: "prompt-ide.collection";
  schemaVersion: 2;
  id: string;
  title: string;
  basePresetId: string | null;
  workflowName: string | null;
  modelBinding: ModelBinding;
  workflowParams?: Record<string, ControlValue>;
  shared: CollectionShared;
  activeSceneId: string | null;
  sceneFolders?: SceneFolder[];
  scenes: PromptScene[];
  lintEnabled: boolean;
  defaultSceneSections: string[];
}

export interface PromptBasePreset {
  kind: "prompt-ide.preset";
  schemaVersion: 2;
  id: string;
  title: string;
  description: string;
  styleTokens: TagToken[];
  negativeTokens: TagToken[];
  styleLora?: ModelSlot | null;
}

export interface CollectionSummary {
  id: string;
  title: string;
  sceneCount: number;
  workflowName: string | null;
  characterLora?: string | null;
  revision: string;
  updatedAt: string;
}

export interface PresetSummary {
  id: string;
  title: string;
  description: string;
  revision: string;
  updatedAt: string;
}

export interface StoredCollectionResponse {
  collection: PromptCollection;
  revision: string;
  updatedAt: string;
}

export interface StoredPresetResponse {
  preset: PromptBasePreset;
  revision: string;
  updatedAt: string;
}

export interface CollectionBundle {
  kind: "prompt-ide.bundle";
  schemaVersion: 2;
  presets: StoredPresetResponse[];
  collections: PromptCollection[];
}

export interface ImportBundleResult {
  imported: Array<{ kind: string; sourceId: string; id: string }>;
  skipped: Array<{ kind: string; id: string }>;
}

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
