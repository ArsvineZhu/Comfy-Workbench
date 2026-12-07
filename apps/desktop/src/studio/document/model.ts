import { defaultTranslate, translateMessage, type Translate } from "@/i18n/catalog";
import type {
  CollectionShared,
  ItemOrigin,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  TagSection,
  TagToken,
} from "@/studio/contracts/document";
import { splitRawPrompt } from "./raw";

const SCENE_DECOR_SECTION = "studio.sceneDecor";
const DEFAULT_SCENE_SECTIONS = ["studio.facialExpression", "studio.actionPose", "studio.cameraComposition", "studio.shotAtmosphere", SCENE_DECOR_SECTION] as const;
const DECOR_NAMES = new Set([translateMessage("zh-CN", SCENE_DECOR_SECTION), translateMessage("en-US", SCENE_DECOR_SECTION)]);

export function createUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function createToken(raw: string, origin?: ItemOrigin, enabled = true): TagToken {
  const token: TagToken = {
    id: createUuid(),
    raw: raw.trim(),
    enabled,
  };
  if (origin) {
    token.origin = origin;
  }
  return token;
}

export function tokensFromRaw(input: string, origin?: ItemOrigin): TagToken[] {
  return splitRawPrompt(input).map((item) => createToken(item, origin));
}

export function createSection(title: string, tokens: TagToken[] = []): TagSection {
  return {
    id: createUuid(),
    title: title.trim() || "未命名分组",
    enabled: true,
    tokens,
  };
}

export function createScene(
  title?: string,
  sectionTitles: readonly string[] = [],
  t: Translate = defaultTranslate,
): PromptScene {
  const configuredSections = sectionTitles.length > 0 ? sectionTitles : DEFAULT_SCENE_SECTIONS.map((key) => t(key));
  const list = configuredSections.some((name) => DECOR_NAMES.has(name))
    ? configuredSections
    : [...configuredSections, t(SCENE_DECOR_SECTION)];
  return {
    id: createUuid(),
    title: title ?? t("studio.numberedScene", { count: 1 }),
    sections: list.map((name) => createSection(name)),
    override: {
      wardrobeMode: "inherit",
      wardrobeTokens: [],
      suppressedTokenIds: [],
    },
    negative: [],
    workflow: {
      overrides: {},
      inputAssets: {},
      randomSeed: true,
      batchSize: 1,
    },
    updatedAt: nowIso(),
  };
}

function emptyShared(): CollectionShared {
  return {
    triggers: [],
    style: [],
    character: [],
    wardrobe: [],
    negative: [],
  };
}

export function createCollection(options: {
  title?: string;
  workflowName?: string | null;
  basePresetId?: string | null;
  sceneTitle?: string;
} = {}, t: Translate = defaultTranslate): PromptCollection {
  const defaultSceneSections = DEFAULT_SCENE_SECTIONS.map((key) => t(key));
  const scene = createScene(options.sceneTitle, defaultSceneSections, t);
  return {
    kind: "prompt-ide.collection",
    schemaVersion: 2,
    id: createUuid(),
    title: options.title?.trim() || t("studio.newCollection"),
    basePresetId: options.basePresetId ?? null,
    workflowName: options.workflowName ?? null,
    modelBinding: {},
    workflowParams: {},
    shared: emptyShared(),
    activeSceneId: scene.id,
    scenes: [scene],
    lintEnabled: true,
    defaultSceneSections,
  };
}

export function createPreset(options: {
  title?: string;
  description?: string;
  styleTokens?: TagToken[];
  negativeTokens?: TagToken[];
} = {}): PromptBasePreset {
  return {
    kind: "prompt-ide.preset",
    schemaVersion: 2,
    id: createUuid(),
    title: options.title?.trim() || "新建基底预设",
    description: options.description ?? "",
    styleTokens: options.styleTokens ?? [],
    negativeTokens: options.negativeTokens ?? [],
  };
}

export function getActiveScene(collection: PromptCollection): PromptScene | null {
  if (!collection.scenes.length) {
    return null;
  }
  return collection.scenes.find((s) => s.id === collection.activeSceneId) ?? collection.scenes[0] ?? null;
}

export function updateSceneInCollection(
  collection: PromptCollection,
  sceneId: string,
  updater: (scene: PromptScene) => PromptScene,
): PromptCollection {
  const ts = nowIso();
  return {
    ...collection,
    scenes: collection.scenes.map((scene) =>
      scene.id === sceneId ? { ...updater(scene), updatedAt: ts } : scene,
    ),
  };
}

export type SceneTokenList = "wardrobe" | "negative" | `section:${string}`;

export function moveSceneToken(
  scene: PromptScene,
  tokenId: string,
  from: SceneTokenList,
  to: SceneTokenList,
  beforeTokenId?: string,
): PromptScene {
  if (beforeTokenId === tokenId) return scene;
  const tokensIn = (list: SceneTokenList) => {
    if (list === "wardrobe") return scene.override.wardrobeTokens;
    if (list === "negative") return scene.negative;
    return scene.sections.find((section) => `section:${section.id}` === list)?.tokens;
  };
  const source = tokensIn(from);
  const destination = tokensIn(to);
  const token = source?.find((item) => item.id === tokenId);
  if (!source || !destination || !token) return scene;

  const remaining = source.filter((item) => item.id !== tokenId);
  const inserted = from === to ? remaining.slice() : destination.slice();
  const index = beforeTokenId ? inserted.findIndex((item) => item.id === beforeTokenId) : -1;
  inserted.splice(index === -1 ? inserted.length : index, 0, token);
  if (from === to && inserted.every((item, i) => item === source[i])) return scene;
  const lists = new Map<SceneTokenList, TagToken[]>([[from, remaining], [to, inserted]]);
  const wardrobeTokens = lists.get("wardrobe");
  return {
    ...scene,
    sections: scene.sections.map((section) => {
      const tokens = lists.get(`section:${section.id}`);
      return tokens ? { ...section, tokens } : section;
    }),
    negative: lists.get("negative") ?? scene.negative,
    override: wardrobeTokens ? {
      ...scene.override,
      wardrobeTokens,
      wardrobeMode: to === "wardrobe" && scene.override.wardrobeMode === "inherit" ? "patch" : scene.override.wardrobeMode,
    } : scene.override,
  };
}
