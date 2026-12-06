import { defaultTranslate, type Translate } from "@/i18n/catalog";
import type {
  CollectionShared,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  TagToken,
} from "@/studio/contracts/document";
import { getActiveScene } from "./model";

type InheritanceLayer = "preset" | "shared" | "scene";
type SharedLayerKey = keyof CollectionShared;

export interface ResolvedTokenEntry {
  token: TagToken;
  layer: InheritanceLayer;
  sourceLabel: string;
  suppressed: boolean;
  polarity: "positive" | "negative";
  sectionId?: string;
  sharedKey?: SharedLayerKey;
}

export interface ResolvedScenePrompt {
  scene: PromptScene | null;
  inheritedPositive: ResolvedTokenEntry[];
  scenePositive: ResolvedTokenEntry[];
  inheritedNegative: ResolvedTokenEntry[];
  sceneNegative: ResolvedTokenEntry[];
  suppressedCount: number;
}

function pushTokenList(
  target: ResolvedTokenEntry[],
  tokens: readonly TagToken[],
  options: {
    layer: InheritanceLayer;
    sourceLabel: string;
    polarity: "positive" | "negative";
    suppressedIds: ReadonlySet<string>;
    sharedKey?: SharedLayerKey;
    sectionId?: string;
  },
): void {
  for (const token of tokens) {
    target.push({
      token,
      layer: options.layer,
      sourceLabel: options.sourceLabel,
      suppressed: options.suppressedIds.has(token.id),
      polarity: options.polarity,
      sharedKey: options.sharedKey,
      sectionId: options.sectionId,
    });
  }
}

export function resolveScenePrompt(
  collection: PromptCollection,
  preset: PromptBasePreset | null,
  sceneArg?: PromptScene | null,
  t: Translate = defaultTranslate,
): ResolvedScenePrompt {
  const scene = sceneArg ?? getActiveScene(collection);
  const suppressedIds = new Set<string>(scene?.override.suppressedTokenIds ?? []);
  const inheritedPositive: ResolvedTokenEntry[] = [];
  const scenePositive: ResolvedTokenEntry[] = [];
  const inheritedNegative: ResolvedTokenEntry[] = [];
  const sceneNegative: ResolvedTokenEntry[] = [];

  if (preset) {
    pushTokenList(inheritedPositive, preset.styleTokens, {
      layer: "preset",
      sourceLabel: t("studio.presetPrefix", { name: preset.title }),
      polarity: "positive",
      suppressedIds,
    });
    pushTokenList(inheritedNegative, preset.negativeTokens, {
      layer: "preset",
      sourceLabel: t("studio.presetPrefix", { name: preset.title }),
      polarity: "negative",
      suppressedIds,
    });
  }

  pushTokenList(inheritedPositive, collection.shared.triggers, {
    layer: "shared",
    sourceLabel: t("studio.sharedTriggers"),
    polarity: "positive",
    suppressedIds,
    sharedKey: "triggers",
  });
  pushTokenList(inheritedPositive, collection.shared.style, {
    layer: "shared",
    sourceLabel: t("studio.collectionStyle"),
    polarity: "positive",
    suppressedIds,
    sharedKey: "style",
  });
  pushTokenList(inheritedPositive, collection.shared.character, {
    layer: "shared",
    sourceLabel: t("studio.sharedCharacter"),
    polarity: "positive",
    suppressedIds,
    sharedKey: "character",
  });

  const wardrobeMode = scene?.override.wardrobeMode ?? "inherit";
  if (wardrobeMode !== "replace") {
    pushTokenList(inheritedPositive, collection.shared.wardrobe, {
      layer: "shared",
      sourceLabel: t("studio.sharedClothing"),
      polarity: "positive",
      suppressedIds,
      sharedKey: "wardrobe",
    });
  }

  pushTokenList(inheritedNegative, collection.shared.negative, {
    layer: "shared",
    sourceLabel: t("studio.collectionNegative"),
    polarity: "negative",
    suppressedIds,
    sharedKey: "negative",
  });

  if (scene) {
    if (wardrobeMode === "patch" || wardrobeMode === "replace") {
      pushTokenList(scenePositive, scene.override.wardrobeTokens, {
        layer: "scene",
        sourceLabel: t(wardrobeMode === "replace" ? "studio.replaceClothing" : "studio.appendClothing"),
        polarity: "positive",
        suppressedIds,
      });
    }
    for (const section of scene.sections) {
      if (!section.enabled) {
        continue;
      }
      pushTokenList(scenePositive, section.tokens, {
        layer: "scene",
        sourceLabel: section.title,
        polarity: "positive",
        suppressedIds,
        sectionId: section.id,
      });
    }
    pushTokenList(sceneNegative, scene.negative, {
      layer: "scene",
      sourceLabel: t("studio.sceneNegativeSource"),
      polarity: "negative",
      suppressedIds,
    });
  }

  const suppressedCount =
    inheritedPositive.filter((entry) => entry.suppressed).length +
    inheritedNegative.filter((entry) => entry.suppressed).length;

  return {
    scene,
    inheritedPositive,
    scenePositive,
    inheritedNegative,
    sceneNegative,
    suppressedCount,
  };
}
