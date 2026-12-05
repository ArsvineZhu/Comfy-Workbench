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

const DEFAULT_SCENE_SECTIONS = ["角色神态", "动作姿势", "景别构图", "镜头氛围"];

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
  title = "场景 1",
  sectionTitles: readonly string[] = DEFAULT_SCENE_SECTIONS,
): PromptScene {
  const list = sectionTitles.length > 0 ? sectionTitles : DEFAULT_SCENE_SECTIONS;
  return {
    id: createUuid(),
    title,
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
} = {}): PromptCollection {
  const scene = createScene(options.sceneTitle ?? "场景 1");
  return {
    kind: "prompt-ide.collection",
    schemaVersion: 2,
    id: createUuid(),
    title: options.title?.trim() || "新建创作合集",
    basePresetId: options.basePresetId ?? null,
    workflowName: options.workflowName ?? null,
    modelBinding: {},
    workflowParams: {},
    shared: emptyShared(),
    activeSceneId: scene.id,
    scenes: [scene],
    lintEnabled: true,
    defaultSceneSections: [...DEFAULT_SCENE_SECTIONS],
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
  let moved: TagToken | undefined;
  const stripped = sections.map((section) => {
    if (section.id !== fromSectionId) {
      return section;
    }
    const found = section.tokens.find((t) => t.id === tokenId);
    if (!found) {
      return section;
    }
    moved = found;
    return {
      ...section,
      tokens: section.tokens.filter((t) => t.id !== tokenId),
    };
  });
  if (!moved) {
    return [...sections];
  }
  const tokenToInsert = moved;
  return stripped.map((section) => {
    if (section.id !== toSectionId) {
      return section;
    }
    const nextTokens = section.tokens.slice();
    const insertAt = beforeTokenId ? nextTokens.findIndex((t) => t.id === beforeTokenId) : -1;
    if (insertAt >= 0) {
      nextTokens.splice(insertAt, 0, tokenToInsert);
    } else {
      nextTokens.push(tokenToInsert);
    }
    return { ...section, tokens: nextTokens };
  });
}
