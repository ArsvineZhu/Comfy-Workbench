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

export function moveTokenInSections(
  sections: readonly TagSection[],
  tokenId: string,
  fromSectionId: string,
  toSectionId: string,
  beforeTokenId?: string,
): TagSection[] {
  if ((fromSectionId === toSectionId && beforeTokenId === tokenId) || !sections.some((s) => s.id === toSectionId)) {
    return [...sections];
  }
  const moved = takeSectionToken(sections, fromSectionId, tokenId);
  if (!moved) {
    return [...sections];
  }
  return moved.sections.map((section) => {
    if (section.id !== toSectionId) {
      return section;
    }
    const nextTokens = section.tokens.slice();
    const insertAt = beforeTokenId ? nextTokens.findIndex((t) => t.id === beforeTokenId) : -1;
    if (insertAt >= 0) {
      nextTokens.splice(insertAt, 0, moved.token);
    } else {
      nextTokens.push(moved.token);
    }
    return { ...section, tokens: nextTokens };
  });
}

function takeSectionToken(sections: readonly TagSection[], sectionId: string, tokenId: string) {
  const source = sections.find((section) => section.id === sectionId);
  const token = source?.tokens.find((item) => item.id === tokenId);
  if (!source || !token) {
    return null;
  }
  return {
    token,
    sections: sections.map((section) => section === source
      ? { ...section, tokens: section.tokens.filter((item) => item.id !== tokenId) }
      : section),
  };
}

export function moveTokenToWardrobe(scene: PromptScene, sectionId: string, tokenId: string): PromptScene {
  const moved = takeSectionToken(scene.sections, sectionId, tokenId);
  if (!moved) {
    return scene;
  }
  return {
    ...scene,
    sections: moved.sections,
    override: {
      ...scene.override,
      wardrobeMode: scene.override.wardrobeMode === "inherit" ? "patch" : scene.override.wardrobeMode,
      wardrobeTokens: [...scene.override.wardrobeTokens, moved.token],
    },
  };
}
