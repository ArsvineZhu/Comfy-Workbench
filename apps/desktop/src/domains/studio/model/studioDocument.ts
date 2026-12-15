import type {
  CollectionShared,
  CollectionSummary,
  ControlField,
  ModelSlot,
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  SceneFolder,
  SceneOverride,
  SceneTagGroups,
  SceneWorkflowState,
  StoredCollection,
  TagSection,
  TagToken,
  WardrobeMode,
} from "@comfy-workbench/protocol";
import type { StudioInboundDraft } from "../../../infra/navigation";

export type SharedLayerKey = keyof CollectionShared;
export type SceneTokenListId = "wardrobe" | "negative" | `section:${string}`;

function matchWorkflowControl(
  controls: readonly ControlField[],
  bindingOrInput: string,
): ControlField | undefined {
  return (
    controls.find((c) => c.bindingKey === bindingOrInput) ??
    controls.find((c) => c.key === bindingOrInput) ??
    controls.find((c) => c.group === "sampling" && c.inputName === bindingOrInput) ??
    controls.find((c) => c.inputName === bindingOrInput)
  );
}

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
};
const CLOSE_DELIMITERS = new Set<string>([")", "]", "}", ">"]);
const WEIGHT_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

let localIdSeq = 0;

export function mintStudioId(prefix: string): string {
  localIdSeq += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  const rand = Math.random().toString(16).slice(2, 10);
  return `${prefix}_${Date.now().toString(16)}${rand}${localIdSeq.toString(16)}`;
}

export interface ParsedTagWeight {
  readonly text: string;
  readonly weight: number | null;
}

export function parseTagWeight(raw: string): ParsedTagWeight {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return { text: trimmed, weight: null };
  let depth = 0;
  let topColonIndex = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < trimmed.length - 1) return { text: trimmed, weight: null };
    } else if (depth === 1 && ch === ":") {
      topColonIndex = i;
    }
  }
  if (depth !== 0 || topColonIndex <= 1) return { text: trimmed, weight: null };
  const tagText = trimmed.slice(1, topColonIndex).trim();
  const weightText = trimmed.slice(topColonIndex + 1, -1).trim();
  if (!tagText || tagText.toLowerCase() === "rating" || !WEIGHT_NUMBER_RE.test(weightText)) {
    return { text: trimmed, weight: null };
  }
  const numeric = Number(weightText);
  if (!Number.isFinite(numeric)) return { text: trimmed, weight: null };
  return { text: tagText, weight: numeric };
}

function stripTagWeight(raw: string): string {
  return parseTagWeight(raw).text;
}

export function canonicalTagName(raw: string): string {
  return stripTagWeight(raw)
    .trim()
    .replace(/\\([()[\]{}])/g, "$1")
    .toLowerCase()
    .replace(/\s+/g, "_");
}

export function formatWeightedTag(raw: string, weight: number | null): string {
  const { text } = parseTagWeight(raw);
  if (!text) return "";
  if (weight === null || !Number.isFinite(weight) || Math.abs(weight - 1) < 0.005) return text;
  const clamped = Math.max(0.1, Math.min(3.0, Math.round(weight * 100) / 100));
  return `(${text}:${clamped.toFixed(2)})`;
}

export function splitCommaTags(input: string): string[] {
  const result: string[] = [];
  const stack: string[] = [];
  let quote: string | null = null;
  let segmentStart = 0;
  const commit = (end: number) => {
    const piece = input.slice(segmentStart, end).trim();
    if (piece) result.push(piece);
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      continue;
    }
    const closing = OPEN_TO_CLOSE[ch];
    if (closing) {
      stack.push(closing);
      continue;
    }
    if (CLOSE_DELIMITERS.has(ch) && stack[stack.length - 1] === ch) {
      stack.pop();
      continue;
    }
    if (stack.length === 0 && (ch === "," || ch === "，" || ch === "\n" || ch === ";")) {
      commit(i);
      segmentStart = i + 1;
    }
  }
  commit(input.length);
  return result;
}

function createTagToken(raw: string, enabled = true, redacted?: boolean): TagToken {
  const clean = raw.trim();
  return redacted
    ? { id: mintStudioId("tok"), raw: clean, enabled, redacted: true }
    : { id: mintStudioId("tok"), raw: clean, enabled };
}

export function tokensFromCommaList(input: string): TagToken[] {
  const parts = splitCommaTags(input);
  const seen = new Set<string>();
  const tokens: TagToken[] = [];
  for (const part of parts) {
    const key = canonicalTagName(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    tokens.push(createTagToken(part));
  }
  return tokens;
}

export function appendUniqueTagTokens(
  existing: readonly TagToken[],
  rawAdditions: readonly string[],
): TagToken[] {
  const seen = new Set<string>(existing.map((t) => canonicalTagName(t.raw)).filter(Boolean));
  const next = [...existing];
  for (const raw of rawAdditions) {
    const clean = raw.trim();
    const key = canonicalTagName(clean);
    if (!clean || !key || seen.has(key)) continue;
    seen.add(key);
    next.push(createTagToken(clean));
  }
  return next;
}

export function createTagSection(title: string, tokens: readonly TagToken[] = []): TagSection {
  return { id: mintStudioId("sec"), title: title.trim() || "Main", tokens: [...tokens] };
}

function createDefaultSceneSections(labels?: readonly string[]): TagSection[] {
  const titles =
    labels && labels.length > 0
      ? labels
      : ["Framing & Composition", "Action & Pose", "Expression", "Environment & Lighting"];
  return titles.map((title) => createTagSection(title));
}

function createEmptySceneOverride(wardrobeMode: WardrobeMode = "inherit"): SceneOverride {
  return { wardrobeMode, wardrobeTokens: [], suppressedTokenIds: [] };
}

function createEmptyWorkflowState(): SceneWorkflowState {
  return { overrides: {}, inputAssets: {} };
}

export function createPromptScene(options?: {
  title?: string;
  folderId?: string;
  sectionTitles?: readonly string[];
}): PromptScene {
  const base: PromptScene = {
    id: mintStudioId("scn"),
    title: options?.title?.trim() || "Scene 1",
    sections: createDefaultSceneSections(options?.sectionTitles),
    override: createEmptySceneOverride("inherit"),
    negative: [],
    workflow: createEmptyWorkflowState(),
  };
  return options?.folderId ? { ...base, folderId: options.folderId } : base;
}

function createEmptySharedLayers(): CollectionShared {
  return { triggers: [], style: [], character: [], wardrobe: [], negative: [] };
}

export function createStarterCollection(options?: {
  title?: string;
  sceneTitle?: string;
  workflowName?: string;
  sectionTitles?: readonly string[];
}): PromptCollection {
  const firstScene = createPromptScene({
    title: options?.sceneTitle ?? "Main Scene",
    sectionTitles: options?.sectionTitles,
  });
  const base: PromptCollection = {
    kind: "prompt-ide.collection",
    id: mintStudioId("col"),
    title: options?.title?.trim() || "Starter Collection",
    activeSceneId: firstScene.id,
    modelBinding: {},
    shared: createEmptySharedLayers(),
    workflowDefault: createEmptyWorkflowState(),
    sceneFolders: [],
    scenes: [firstScene],
  };
  return options?.workflowName ? { ...base, workflowName: options.workflowName } : base;
}

export function createBasePreset(options?: {
  title?: string;
  styleRaw?: string;
  negativeRaw?: string;
  styleLora?: ModelSlot;
}): PromptBasePreset {
  const preset: PromptBasePreset = {
    kind: "prompt-ide.preset",
    id: mintStudioId("prs"),
    title: options?.title?.trim() || "New Base Preset",
    styleTokens: tokensFromCommaList(options?.styleRaw ?? "masterpiece, best quality"),
    negativeTokens: tokensFromCommaList(
      options?.negativeRaw ?? "lowres, bad anatomy, bad hands, worst quality",
    ),
  };
  return options?.styleLora && options.styleLora.name.trim()
    ? { ...preset, styleLora: options.styleLora }
    : preset;
}

export function getActiveScene(collection: PromptCollection): PromptScene | null {
  if (collection.scenes.length === 0) return null;
  if (collection.activeSceneId) {
    const matched = collection.scenes.find((s) => s.id === collection.activeSceneId);
    if (matched) return matched;
  }
  return collection.scenes[0] ?? null;
}

export function updateSceneInCollection(
  collection: PromptCollection,
  sceneId: string,
  updater: (scene: PromptScene) => PromptScene,
): PromptCollection {
  let changed = false;
  const nextScenes = collection.scenes.map((scene) => {
    if (scene.id !== sceneId) return scene;
    const next = updater(scene);
    if (next !== scene) changed = true;
    return next;
  });
  return changed ? { ...collection, scenes: nextScenes } : collection;
}

function readSceneTokenList(scene: PromptScene, listId: SceneTokenListId): readonly TagToken[] {
  if (listId === "wardrobe") return scene.override.wardrobeTokens;
  if (listId === "negative") return scene.negative;
  const secId = listId.slice("section:".length);
  return scene.sections.find((s) => s.id === secId)?.tokens ?? [];
}

function writeSceneTokenList(
  scene: PromptScene,
  listId: SceneTokenListId,
  tokens: readonly TagToken[],
): PromptScene {
  if (listId === "wardrobe") {
    return { ...scene, override: { ...scene.override, wardrobeTokens: [...tokens] } };
  }
  if (listId === "negative") return { ...scene, negative: [...tokens] };
  const secId = listId.slice("section:".length);
  return {
    ...scene,
    sections: scene.sections.map((s) => (s.id === secId ? { ...s, tokens: [...tokens] } : s)),
  };
}

export function moveTokenAcrossSceneLists(
  scene: PromptScene,
  tokenId: string,
  from: SceneTokenListId,
  to: SceneTokenListId,
  beforeTokenId?: string,
): PromptScene {
  if (from === to && beforeTokenId === tokenId) return scene;
  const sourceTokens = readSceneTokenList(scene, from);
  const moving = sourceTokens.find((t) => t.id === tokenId);
  if (!moving) return scene;
  const remainingSource = sourceTokens.filter((t) => t.id !== tokenId);
  if (from === to) {
    const nextList = [...remainingSource];
    const insertIdx = beforeTokenId ? nextList.findIndex((t) => t.id === beforeTokenId) : -1;
    if (insertIdx >= 0) nextList.splice(insertIdx, 0, moving);
    else nextList.push(moving);
    return writeSceneTokenList(scene, from, nextList);
  }
  const targetTokens = [...readSceneTokenList(scene, to)];
  const insertIdx = beforeTokenId ? targetTokens.findIndex((t) => t.id === beforeTokenId) : -1;
  if (insertIdx >= 0) targetTokens.splice(insertIdx, 0, moving);
  else targetTokens.push(moving);
  const afterSource = writeSceneTokenList(scene, from, remainingSource);
  return writeSceneTokenList(afterSource, to, targetTokens);
}

function cloneTokensWithFreshIds(tokens: readonly TagToken[]): TagToken[] {
  return tokens.map((tok) => {
    const next: TagToken = { id: mintStudioId("tok"), raw: tok.raw, enabled: tok.enabled };
    return tok.redacted ? { ...next, redacted: true } : next;
  });
}

export function cloneSceneWithFreshIds(scene: PromptScene, nextTitle: string): PromptScene {
  const cloned: PromptScene = {
    id: mintStudioId("scn"),
    title: nextTitle,
    sections: scene.sections.map((sec) => ({
      id: mintStudioId("sec"),
      title: sec.title,
      tokens: cloneTokensWithFreshIds(sec.tokens),
    })),
    override: {
      wardrobeMode: scene.override.wardrobeMode,
      wardrobeTokens: cloneTokensWithFreshIds(scene.override.wardrobeTokens),
      suppressedTokenIds: [...scene.override.suppressedTokenIds],
    },
    negative: cloneTokensWithFreshIds(scene.negative),
    workflow: {
      overrides: scene.workflow.overrides ? { ...scene.workflow.overrides } : {},
      inputAssets: scene.workflow.inputAssets ? { ...scene.workflow.inputAssets } : {},
    },
  };
  return scene.folderId ? { ...cloned, folderId: scene.folderId } : cloned;
}

export function duplicateCollectionWithFreshIds(
  source: PromptCollection,
  nextTitle: string,
): PromptCollection {
  const folderIdMap = new Map<string, string>();
  const folders: SceneFolder[] = (source.sceneFolders ?? []).map((folder) => {
    const nextId = mintStudioId("fld");
    folderIdMap.set(folder.id, nextId);
    return { id: nextId, title: folder.title };
  });
  const sharedTokenIdMap = new Map<string, string>();
  const remapSharedTokens = (list: readonly TagToken[]): TagToken[] =>
    list.map((tok) => {
      const nextId = mintStudioId("tok");
      sharedTokenIdMap.set(tok.id, nextId);
      return tok.redacted
        ? { id: nextId, raw: tok.raw, enabled: tok.enabled, redacted: true }
        : { id: nextId, raw: tok.raw, enabled: tok.enabled };
    });
  const shared: CollectionShared = {
    triggers: remapSharedTokens(source.shared.triggers),
    style: remapSharedTokens(source.shared.style),
    character: remapSharedTokens(source.shared.character),
    wardrobe: remapSharedTokens(source.shared.wardrobe),
    negative: remapSharedTokens(source.shared.negative),
  };
  let nextActiveSceneId: string | undefined;
  const scenes: PromptScene[] = source.scenes.map((sc) => {
    const cloned = cloneSceneWithFreshIds(sc, sc.title);
    const remappedSuppressed = sc.override.suppressedTokenIds.map(
      (id) => sharedTokenIdMap.get(id) ?? id,
    );
    const mappedFolder = sc.folderId ? folderIdMap.get(sc.folderId) : undefined;
    if (sc.id === source.activeSceneId) nextActiveSceneId = cloned.id;
    const baseScene: PromptScene = {
      ...cloned,
      override: { ...cloned.override, suppressedTokenIds: remappedSuppressed },
    };
    if (mappedFolder) return { ...baseScene, folderId: mappedFolder };
    const { folderId: _removed, ...withoutFolder } = baseScene;
    return withoutFolder;
  });
  const result: PromptCollection = {
    kind: "prompt-ide.collection",
    id: mintStudioId("col"),
    title: nextTitle,
    activeSceneId: nextActiveSceneId ?? scenes[0]?.id,
    modelBinding: { ...source.modelBinding },
    shared,
    workflowDefault: {
      overrides: source.workflowDefault.overrides ? { ...source.workflowDefault.overrides } : {},
      inputAssets: source.workflowDefault.inputAssets
        ? { ...source.workflowDefault.inputAssets }
        : {},
    },
    sceneFolders: folders,
    scenes,
  };
  return {
    ...result,
    ...(source.basePresetId ? { basePresetId: source.basePresetId } : {}),
    ...(source.workflowName ? { workflowName: source.workflowName } : {}),
  };
}

export interface SwapCharacterOptions {
  readonly title: string;
  readonly characterLora: string;
  readonly characterStrength: number;
  readonly triggersRaw: string;
  readonly characterRaw: string;
  readonly wardrobeMode: "keep" | "replace";
  readonly wardrobeRaw?: string;
}

export function buildSwappedCharacterCollection(
  source: PromptCollection,
  controls: readonly ControlField[],
  opts: SwapCharacterOptions,
): PromptCollection {
  const duplicated = duplicateCollectionWithFreshIds(source, opts.title.trim() || source.title);
  const removedOldSharedIds = new Set<string>();
  for (const t of source.shared.triggers) removedOldSharedIds.add(t.id);
  for (const t of source.shared.character) removedOldSharedIds.add(t.id);
  if (opts.wardrobeMode === "replace") {
    for (const t of source.shared.wardrobe) removedOldSharedIds.add(t.id);
  }

  const charLoraCtrl = matchWorkflowControl(controls, "characterLora");
  const charStrCtrl = matchWorkflowControl(controls, "characterStrength");
  const cleanLora = opts.characterLora.trim();
  const hasLora = Boolean(cleanLora && cleanLora !== "None");
  const strength = Number.isFinite(opts.characterStrength) ? opts.characterStrength : 1.0;

  const nextDefaultOverrides: Record<string, unknown> = {
    ...(duplicated.workflowDefault.overrides ?? {}),
  };
  const loraTargetKey = charLoraCtrl?.key ?? "characterLora";
  const strTargetKey = charStrCtrl?.key ?? "characterStrength";
  if (hasLora) {
    nextDefaultOverrides[loraTargetKey] = cleanLora;
    nextDefaultOverrides[strTargetKey] = strength;
  } else {
    delete nextDefaultOverrides[loraTargetKey];
    delete nextDefaultOverrides["characterLora"];
    delete nextDefaultOverrides[strTargetKey];
    delete nextDefaultOverrides["characterStrength"];
  }

  const stripSceneKeys = new Set<string>(
    ["characterLora", "characterStrength", charLoraCtrl?.key, charStrCtrl?.key].filter(
      (k): k is string => Boolean(k),
    ),
  );

  let nextModelBinding = { ...duplicated.modelBinding };
  if (hasLora) {
    nextModelBinding = {
      ...nextModelBinding,
      characterLora: { name: cleanLora, strength },
    };
  } else {
    const { characterLora: _removed, ...rest } = nextModelBinding;
    nextModelBinding = rest;
  }

  const nextShared: CollectionShared = {
    ...duplicated.shared,
    triggers: tokensFromCommaList(opts.triggersRaw),
    character: tokensFromCommaList(opts.characterRaw),
    wardrobe:
      opts.wardrobeMode === "replace"
        ? tokensFromCommaList(opts.wardrobeRaw ?? "")
        : duplicated.shared.wardrobe,
  };

  const nextScenes = duplicated.scenes.map((sc) => {
    const nextOv = { ...(sc.workflow.overrides ?? {}) };
    for (const k of stripSceneKeys) delete nextOv[k];
    return {
      ...sc,
      override: {
        ...sc.override,
        suppressedTokenIds: sc.override.suppressedTokenIds.filter(
          (id) => !removedOldSharedIds.has(id),
        ),
      },
      workflow: {
        ...sc.workflow,
        overrides: nextOv,
      },
    };
  });

  return {
    ...duplicated,
    modelBinding: nextModelBinding,
    shared: nextShared,
    workflowDefault: {
      ...duplicated.workflowDefault,
      overrides: nextDefaultOverrides,
    },
    scenes: nextScenes,
  };
}

export interface InboundSceneLabels {
  readonly restoredPrefix: string;
  readonly restoredFallbackTitle: string;
  readonly restoredSectionTitle: string;
  readonly importedSceneTitle: string;
  readonly importedSectionTitle: string;
}

export function buildSceneFromInboundDraft(
  collection: PromptCollection,
  preset: PromptBasePreset | null,
  controls: readonly ControlField[],
  draft: Omit<StudioInboundDraft, "id">,
  labels: InboundSceneLabels,
): PromptScene {
  const isRunRestore =
    draft.source === "history" ||
    Boolean(draft.overrides && Object.keys(draft.overrides).length > 0) ||
    draft.seedUsed !== undefined;

  const byKey = new Map<string, ControlField>();
  const byBinding = new Map<string, ControlField>();
  for (const ctrl of controls) {
    byKey.set(ctrl.key, ctrl);
    if (ctrl.bindingKey) byBinding.set(ctrl.bindingKey, ctrl);
  }

  const overrides: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(draft.overrides ?? {})) {
    if (v === undefined || v === null) continue;
    const mapped = !byKey.has(k) ? byBinding.get(k) : undefined;
    const targetKey = mapped ? mapped.key : k;
    if (!(targetKey in overrides)) overrides[targetKey] = v;
  }
  if (typeof draft.seedUsed === "number" && Number.isFinite(draft.seedUsed)) {
    const seedCtrl = matchWorkflowControl(controls, "seed");
    overrides[seedCtrl ? seedCtrl.key : "seed"] = Math.trunc(draft.seedUsed);
  }

  const inputAssets: Record<string, string> = {};
  const firstImageCtrl = controls.find((c) => c.kind === "image");
  for (const [k, sha] of Object.entries(draft.inputAssets ?? {})) {
    if (typeof sha === "string" && sha.trim()) {
      const mapped = !byKey.has(k)
        ? (byBinding.get(k) ?? (k === "reference" ? firstImageCtrl : undefined))
        : undefined;
      const targetKey = mapped ? mapped.key : k;
      inputAssets[targetKey] = sha.trim();
    }
  }

  if (!isRunRestore) {
    return {
      id: mintStudioId("scn"),
      title: draft.title.trim() || labels.importedSceneTitle,
      sections: [
        createTagSection(labels.importedSectionTitle, tokensFromCommaList(draft.positive)),
      ],
      override: createEmptySceneOverride("inherit"),
      negative: tokensFromCommaList(draft.negative),
      workflow: { overrides, inputAssets },
    };
  }

  const suppressedIds = new Set<string>();
  const collectIds = (list: readonly TagToken[]) => {
    for (const tok of list) suppressedIds.add(tok.id);
  };
  if (preset) {
    collectIds(preset.styleTokens);
    collectIds(preset.negativeTokens);
  }
  collectIds(collection.shared.triggers);
  collectIds(collection.shared.style);
  collectIds(collection.shared.character);
  collectIds(collection.shared.wardrobe);
  collectIds(collection.shared.negative);

  const rawTitle = draft.title.trim() || labels.restoredFallbackTitle;
  const compact = rawTitle.length > 36 ? `${rawTitle.slice(0, 36)}…` : rawTitle;
  const title = compact.startsWith(labels.restoredPrefix)
    ? compact
    : `${labels.restoredPrefix}${compact}`;

  return {
    id: mintStudioId("scn"),
    title,
    sections: [createTagSection(labels.restoredSectionTitle, tokensFromCommaList(draft.positive))],
    override: {
      wardrobeMode: "replace",
      wardrobeTokens: [],
      suppressedTokenIds: [...suppressedIds],
    },
    negative: tokensFromCommaList(draft.negative),
    workflow: { overrides, inputAssets },
  };
}

export function reorderSceneWithinCollection(
  collection: PromptCollection,
  sceneId: string,
  direction: -1 | 1,
): PromptCollection {
  const current = collection.scenes.find((s) => s.id === sceneId);
  if (!current) return collection;
  const sameFolder = collection.scenes.filter(
    (s) => (s.folderId ?? "") === (current.folderId ?? ""),
  );
  const posInFolder = sameFolder.findIndex((s) => s.id === sceneId);
  const swapTarget = sameFolder[posInFolder + direction];
  if (!swapTarget) return collection;
  const idxA = collection.scenes.findIndex((s) => s.id === sceneId);
  const idxB = collection.scenes.findIndex((s) => s.id === swapTarget.id);
  if (idxA < 0 || idxB < 0) return collection;
  const nextScenes = [...collection.scenes];
  const itemA = nextScenes[idxA];
  const itemB = nextScenes[idxB];
  if (!itemA || !itemB) return collection;
  nextScenes[idxA] = itemB;
  nextScenes[idxB] = itemA;
  return { ...collection, scenes: nextScenes };
}

export function toCollectionSummary(stored: StoredCollection): CollectionSummary {
  const col = stored.collection;
  const charLora = col.modelBinding.characterLora?.name;
  return {
    id: col.id,
    title: col.title,
    ...(col.workflowName ? { workflowName: col.workflowName } : {}),
    sceneCount: col.scenes.length,
    ...(charLora ? { characterLora: charLora } : {}),
    revision: stored.revision,
    updatedAt: stored.updatedAt,
  };
}

export function insertPositiveTagsIntoScene(
  sc: PromptScene,
  rawTags: readonly string[],
  sectionTitle?: string,
  fallbackTitle = "Base tags",
): PromptScene {
  const clean = rawTags.map((t) => t.trim()).filter(Boolean);
  if (clean.length === 0) return sc;
  if (sectionTitle) {
    const idx = sc.sections.findIndex(
      (sec) => sec.title.toLowerCase() === sectionTitle.toLowerCase(),
    );
    if (idx >= 0) {
      return {
        ...sc,
        sections: sc.sections.map((sec, i) =>
          i === idx ? { ...sec, tokens: appendUniqueTagTokens(sec.tokens, clean) } : sec,
        ),
      };
    }
    return {
      ...sc,
      sections: [...sc.sections, createTagSection(sectionTitle, appendUniqueTagTokens([], clean))],
    };
  }
  const first = sc.sections[0];
  if (!first) {
    return {
      ...sc,
      sections: [createTagSection(fallbackTitle, appendUniqueTagTokens([], clean))],
    };
  }
  return {
    ...sc,
    sections: [
      { ...first, tokens: appendUniqueTagTokens(first.tokens, clean) },
      ...sc.sections.slice(1),
    ],
  };
}

export function applySceneTagGroupsToCollection(
  col: PromptCollection,
  groups: SceneTagGroups,
  sectionTitles: {
    readonly composition: string;
    readonly pose: string;
    readonly lighting: string;
  },
): PromptCollection {
  const norm = (items: readonly string[]) => items.map((t) => t.replace(/_/g, " ")).filter(Boolean);
  const nextShared = {
    ...col.shared,
    triggers: appendUniqueTagTokens(col.shared.triggers, norm(groups.triggers)),
    style: appendUniqueTagTokens(col.shared.style, norm(groups.style)),
    character: appendUniqueTagTokens(col.shared.character, norm(groups.character)),
  };
  const activeId = col.activeSceneId ?? col.scenes[0]?.id;
  const buckets = [
    { title: sectionTitles.composition, list: groups.composition },
    { title: sectionTitles.pose, list: groups.pose },
    { title: sectionTitles.lighting, list: [...groups.environment, ...groups.lighting] },
  ];
  const wardrobeClean = norm(groups.wardrobe);
  const negClean = norm(groups.negative);
  const nextScenes = col.scenes.map((sc) => {
    if (sc.id !== activeId) return sc;
    let updated = sc;
    for (const b of buckets) {
      updated = insertPositiveTagsIntoScene(updated, norm(b.list), b.title);
    }
    return {
      ...updated,
      override:
        wardrobeClean.length > 0
          ? {
              ...updated.override,
              wardrobeMode:
                updated.override.wardrobeMode === "inherit"
                  ? "patch"
                  : updated.override.wardrobeMode,
              wardrobeTokens: appendUniqueTagTokens(updated.override.wardrobeTokens, wardrobeClean),
            }
          : updated.override,
      negative: appendUniqueTagTokens(updated.negative, negClean),
    };
  });
  return { ...col, shared: nextShared, scenes: nextScenes };
}
