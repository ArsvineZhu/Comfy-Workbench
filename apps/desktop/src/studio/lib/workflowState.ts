import type { JsonValue } from "@comfy-workbench/protocol";
import type { ControlValue } from "@/api/history";
import { defaultTranslate, type Translate } from "@/i18n/catalog";
import type {
  PromptBasePreset,
  PromptCollection,
  PromptScene,
  SceneWorkflowState,
  TagToken,
} from "@/studio/contracts/document";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { createSection, createUuid, nowIso, tokensFromRaw } from "@/studio/document/model";
import {
  findCharacterLoraControl,
  findCharacterStrengthControl,
  findCheckpointControl,
  findStyleLoraControl,
  findStyleStrengthControl,
  findWorkflowControl,
} from "./workflowControls";

export type ControlProvenance = "default" | "collection" | "scene";

export interface EffectiveWorkflowState {
  values: Record<string, ControlValue>;
  inputAssets: Record<string, string>;
  randomSeed: boolean;
  batchSize: number;
  provenanceByKey: Record<string, ControlProvenance>;
}

export interface ApplyWorkflowPatchOptions {
  targetScope?: "collection" | "scene";
  inputAssetPatch?: Record<string, string | null>;
  preserveSceneOverrides?: boolean;
}

export interface SwapCharacterOptions {
  title: string;
  characterLora: string;
  characterStrength?: number;
  triggersRaw: string;
  characterRaw: string;
  wardrobeMode: "keep" | "replace";
  wardrobeRaw?: string;
}

export interface RestoreRunPayload {
  title: string;
  positive: string;
  negative: string;
  workflowName?: string | null;
  overrides?: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  seedUsed?: number;
  batchSize?: number;
}

function asControlValue(value: JsonValue | undefined): ControlValue | undefined {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
}

function hasOwn(record: Record<string, JsonValue> | undefined, key: string): boolean {
  return Boolean(record && Object.prototype.hasOwnProperty.call(record, key) && asControlValue(record[key]) !== undefined);
}

function isValidSceneBatchSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 16;
}

function isNonEmptyModelName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim() !== "None";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function resolveTargetSceneId(collection: PromptCollection, sceneId: string | null | undefined): string | null {
  return sceneId ?? collection.activeSceneId ?? collection.scenes[0]?.id ?? null;
}

function emptySceneWorkflow(): SceneWorkflowState {
  return { overrides: {}, inputAssets: {}, randomSeed: true, batchSize: 1 };
}

function indexControls(controls: readonly WorkflowControlField[]) {
  const byKey = new Map<string, WorkflowControlField>();
  const byBinding = new Map<string, WorkflowControlField>();
  for (const ctrl of controls) {
    byKey.set(ctrl.key, ctrl);
    if (ctrl.bindingKey) byBinding.set(ctrl.bindingKey, ctrl);
  }
  return { byKey, byBinding };
}

function lookupOverrideValue(
  record: Record<string, JsonValue> | undefined,
  control: WorkflowControlField | undefined,
  fallbackKey?: string,
): ControlValue | undefined {
  if (!record) return undefined;
  if (control) {
    if (hasOwn(record, control.key)) return asControlValue(record[control.key]);
    if (control.bindingKey && hasOwn(record, control.bindingKey)) return asControlValue(record[control.bindingKey]);
  }
  return fallbackKey && hasOwn(record, fallbackKey) ? asControlValue(record[fallbackKey]) : undefined;
}

function modelBindingFallbackValue(
  control: WorkflowControlField,
  collection: PromptCollection | null | undefined,
  charLoraKey: string | undefined,
  styleLoraKey: string | undefined,
): ControlValue | undefined {
  const mb = collection?.modelBinding;
  if (!mb) return undefined;
  const bk = control.bindingKey;
  if (bk === "checkpoint" || control.inputName === "ckpt_name") {
    return isNonEmptyModelName(mb.checkpoint) ? mb.checkpoint : undefined;
  }
  if (bk === "characterLora" || control.inputName === "character_lora" || control.key === charLoraKey) {
    return isNonEmptyModelName(mb.characterLora?.name) ? mb.characterLora.name : undefined;
  }
  if (bk === "characterStrength") {
    return isFiniteNumber(mb.characterLora?.strength) ? mb.characterLora.strength : undefined;
  }
  if (bk === "styleLora" || control.inputName === "style_lora" || control.key === styleLoraKey) {
    return isNonEmptyModelName(mb.styleLora?.name) ? mb.styleLora.name : undefined;
  }
  if (bk === "styleStrength") {
    return isFiniteNumber(mb.styleLora?.strength) ? mb.styleLora.strength : undefined;
  }
  return undefined;
}

export function resolveEffectiveWorkflowValues(
  controls: readonly WorkflowControlField[],
  collection: PromptCollection | null | undefined,
  scene: PromptScene | null | undefined,
): EffectiveWorkflowState {
  const values: Record<string, ControlValue> = {};
  const provenanceByKey: Record<string, ControlProvenance> = {};
  const claimedKeys = new Set<string>();
  const charLoraKey = findCharacterLoraControl(controls)?.key;
  const styleLoraKey = findStyleLoraControl(controls)?.key;

  for (const control of controls) {
    claimedKeys.add(control.key);
    if (control.bindingKey) claimedKeys.add(control.bindingKey);
    const sceneVal = lookupOverrideValue(scene?.workflow?.overrides, control);
    if (sceneVal !== undefined) {
      values[control.key] = sceneVal;
      provenanceByKey[control.key] = "scene";
      continue;
    }
    const colVal = lookupOverrideValue(collection?.workflowParams, control);
    if (colVal !== undefined) {
      values[control.key] = colVal;
      provenanceByKey[control.key] = "collection";
      continue;
    }
    const mbVal = modelBindingFallbackValue(control, collection, charLoraKey, styleLoraKey);
    if (mbVal !== undefined) {
      values[control.key] = mbVal;
      provenanceByKey[control.key] = "collection";
      continue;
    }
    const defaultVal = asControlValue(control.defaultValue);
    if (defaultVal !== undefined) {
      values[control.key] = defaultVal;
    }
    provenanceByKey[control.key] = "default";
  }

  for (const [k, raw] of Object.entries(collection?.workflowParams ?? {})) {
    const v = asControlValue(raw);
    if (!claimedKeys.has(k) && v !== undefined) {
      values[k] = v;
      provenanceByKey[k] = "collection";
    }
  }
  for (const [k, raw] of Object.entries(scene?.workflow?.overrides ?? {})) {
    const v = asControlValue(raw);
    if (!claimedKeys.has(k) && v !== undefined) {
      values[k] = v;
      provenanceByKey[k] = "scene";
    }
  }

  const inputAssets: Record<string, string> = {};
  for (const [k, sha] of Object.entries(scene?.workflow?.inputAssets ?? {})) {
    if (typeof sha === "string" && sha.trim()) inputAssets[k] = sha.trim();
  }

  return {
    values,
    inputAssets,
    randomSeed: typeof scene?.workflow?.randomSeed === "boolean" ? scene.workflow.randomSeed : true,
    batchSize: isValidSceneBatchSize(scene?.workflow?.batchSize) ? scene.workflow.batchSize : 1,
    provenanceByKey,
  };
}

function syncLoraSlot(
  existing: { name: string; strength: number } | undefined,
  loraCtrl: WorkflowControlField | undefined,
  strCtrl: WorkflowControlField | undefined,
  loraAlias: string,
  strAlias: string,
  nextWorkflowParams: Record<string, JsonValue>,
  touchedKeys: ReadonlySet<string>,
): { name: string; strength: number } | undefined {
  const loraTouched = touchedKeys.has(loraAlias) || Boolean(loraCtrl && touchedKeys.has(loraCtrl.key));
  const strTouched = touchedKeys.has(strAlias) || Boolean(strCtrl && touchedKeys.has(strCtrl.key));
  if (!loraTouched && !strTouched) return existing;

  const paramName = lookupOverrideValue(nextWorkflowParams, loraCtrl, loraAlias);
  const rawName = loraTouched ? paramName : (paramName ?? existing?.name);
  const rawStrength = lookupOverrideValue(nextWorkflowParams, strCtrl, strAlias);
  const fallbackStrength = existing?.strength ?? (typeof strCtrl?.defaultValue === "number" ? strCtrl.defaultValue : 1);
  const strength = isFiniteNumber(rawStrength) ? rawStrength : fallbackStrength;
  if (isNonEmptyModelName(rawName)) return { name: rawName, strength };
  return loraTouched ? undefined : existing;
}

function syncModelBinding(
  collection: PromptCollection,
  controls: readonly WorkflowControlField[],
  nextWorkflowParams: Record<string, JsonValue>,
  touchedKeys: ReadonlySet<string>,
): PromptCollection["modelBinding"] {
  const ckptCtrl = findCheckpointControl(controls);
  const nextBinding: PromptCollection["modelBinding"] = { ...collection.modelBinding };

  if (touchedKeys.has("checkpoint") || Boolean(ckptCtrl && touchedKeys.has(ckptCtrl.key))) {
    const val = lookupOverrideValue(nextWorkflowParams, ckptCtrl, "checkpoint");
    nextBinding.checkpoint = isNonEmptyModelName(val) ? val : undefined;
  }
  nextBinding.characterLora = syncLoraSlot(
    nextBinding.characterLora,
    findCharacterLoraControl(controls),
    findCharacterStrengthControl(controls),
    "characterLora",
    "characterStrength",
    nextWorkflowParams,
    touchedKeys,
  );
  nextBinding.styleLora = syncLoraSlot(
    nextBinding.styleLora,
    findStyleLoraControl(controls),
    findStyleStrengthControl(controls),
    "styleLora",
    "styleStrength",
    nextWorkflowParams,
    touchedKeys,
  );
  return nextBinding;
}

export function applyWorkflowPatchToCollection(
  collection: PromptCollection,
  sceneId: string | null | undefined,
  controls: readonly WorkflowControlField[],
  patch: Record<string, ControlValue>,
  options?: ApplyWorkflowPatchOptions,
): PromptCollection {
  const { byKey, byBinding } = indexControls(controls);
  const collectionPatch: Record<string, ControlValue> = {};
  const scenePatch: Record<string, ControlValue> = {};
  const aliasesToClear = new Set<string>();

  for (const [rawKey, value] of Object.entries(patch)) {
    const ctrl = byKey.get(rawKey) ?? byBinding.get(rawKey);
    const canonicalKey = ctrl ? ctrl.key : rawKey;
    const scope: "collection" | "scene" =
      ctrl?.kind === "image" ? "scene" : (options?.targetScope ?? (ctrl?.scope === "collection" ? "collection" : "scene"));

    if (scope === "collection") {
      collectionPatch[canonicalKey] = value;
      aliasesToClear.add(canonicalKey);
    } else {
      scenePatch[canonicalKey] = value;
    }
    if (ctrl?.bindingKey && ctrl.bindingKey !== canonicalKey) aliasesToClear.add(ctrl.bindingKey);
  }

  const nextWorkflowParams: Record<string, JsonValue> = { ...(collection.workflowParams ?? {}) };
  const touchedCollectionKeys = new Set<string>();
  for (const [k, v] of Object.entries(collectionPatch)) {
    nextWorkflowParams[k] = v;
    touchedCollectionKeys.add(k);
    const ctrl = byKey.get(k);
    if (ctrl?.bindingKey && ctrl.bindingKey !== k) {
      delete nextWorkflowParams[ctrl.bindingKey];
      touchedCollectionKeys.add(ctrl.bindingKey);
    }
  }

  const nextModelBinding =
    touchedCollectionKeys.size > 0
      ? syncModelBinding(collection, controls, nextWorkflowParams, touchedCollectionKeys)
      : collection.modelBinding;

  const targetSceneId = options?.preserveSceneOverrides ? null : resolveTargetSceneId(collection, sceneId);
  const hasAssetPatch = Boolean(options?.inputAssetPatch && Object.keys(options.inputAssetPatch).length > 0);
  if (!targetSceneId || (!Object.keys(scenePatch).length && !aliasesToClear.size && !hasAssetPatch)) {
    return { ...collection, workflowParams: nextWorkflowParams, modelBinding: nextModelBinding };
  }

  const ts = nowIso();
  const nextScenes = collection.scenes.map((scene) => {
    if (scene.id !== targetSceneId) return scene;
    const baseWf = scene.workflow ?? emptySceneWorkflow();
    const nextOverrides: Record<string, JsonValue> = { ...baseWf.overrides };
    const nextInputAssets: Record<string, string> = { ...(baseWf.inputAssets ?? {}) };

    for (const k of aliasesToClear) delete nextOverrides[k];
    for (const [k, v] of Object.entries(scenePatch)) {
      nextOverrides[k] = v;
      if (v === "" && (byKey.get(k)?.kind === "image" || k in nextInputAssets)) delete nextInputAssets[k];
    }
    for (const [rawKey, sha] of Object.entries(options?.inputAssetPatch ?? {})) {
      const ctrl = byKey.get(rawKey) ?? byBinding.get(rawKey);
      const assetKey = ctrl ? ctrl.key : rawKey;
      if (sha && sha.trim()) nextInputAssets[assetKey] = sha.trim();
      else delete nextInputAssets[assetKey];
    }
    return {
      ...scene,
      workflow: { ...baseWf, overrides: nextOverrides, inputAssets: nextInputAssets },
      updatedAt: ts,
    };
  });

  return { ...collection, workflowParams: nextWorkflowParams, modelBinding: nextModelBinding, scenes: nextScenes };
}

export function resetControlOverride(
  collection: PromptCollection,
  sceneId: string | null | undefined,
  controls: readonly WorkflowControlField[],
  key: string,
  layer: "scene" | "collection",
): PromptCollection {
  const ctrl = controls.find((c) => c.key === key || c.bindingKey === key);
  const canonicalKey = ctrl ? ctrl.key : key;

  if (layer === "collection") {
    const nextWorkflowParams: Record<string, JsonValue> = { ...(collection.workflowParams ?? {}) };
    delete nextWorkflowParams[canonicalKey];
    const touched = new Set<string>([canonicalKey]);
    if (ctrl?.bindingKey) {
      delete nextWorkflowParams[ctrl.bindingKey];
      touched.add(ctrl.bindingKey);
    }
    return {
      ...collection,
      workflowParams: nextWorkflowParams,
      modelBinding: syncModelBinding(collection, controls, nextWorkflowParams, touched),
    };
  }

  const targetSceneId = resolveTargetSceneId(collection, sceneId);
  if (!targetSceneId) return collection;
  const ts = nowIso();
  return {
    ...collection,
    scenes: collection.scenes.map((scene) => {
      if (scene.id !== targetSceneId || !scene.workflow) return scene;
      const nextOverrides = { ...scene.workflow.overrides };
      delete nextOverrides[canonicalKey];
      if (ctrl?.bindingKey) delete nextOverrides[ctrl.bindingKey];
      const nextInputAssets = { ...(scene.workflow.inputAssets ?? {}) };
      if (ctrl?.kind === "image" || canonicalKey in nextInputAssets) delete nextInputAssets[canonicalKey];
      return {
        ...scene,
        workflow: { ...scene.workflow, overrides: nextOverrides, inputAssets: nextInputAssets },
        updatedAt: ts,
      };
    }),
  };
}

export function promoteControlToCollection(
  collection: PromptCollection,
  sceneId: string | null | undefined,
  controls: readonly WorkflowControlField[],
  key: string,
): PromptCollection {
  const ctrl = controls.find((c) => c.key === key || c.bindingKey === key);
  if (ctrl?.kind === "image") return collection;
  const targetSceneId = resolveTargetSceneId(collection, sceneId);
  const scene = collection.scenes.find((s) => s.id === targetSceneId) ?? null;
  const canonicalKey = ctrl ? ctrl.key : key;
  const val = resolveEffectiveWorkflowValues(controls, collection, scene).values[canonicalKey];
  if (val === undefined) return collection;
  return applyWorkflowPatchToCollection(collection, targetSceneId, controls, { [canonicalKey]: val }, {
    targetScope: "collection",
  });
}

function addTokenIds(target: Set<string>, lists: readonly (readonly TagToken[])[]) {
  for (const list of lists) {
    for (const token of list) target.add(token.id);
  }
}

export function buildSwappedCharacterCollection(
  collection: PromptCollection,
  controls: readonly WorkflowControlField[],
  opts: SwapCharacterOptions,
): PromptCollection {
  const cloned = structuredClone(collection);
  cloned.id = createUuid();
  cloned.title = opts.title.trim() || `${collection.title} · 换角`;

  const removedSharedIds = new Set<string>();
  addTokenIds(removedSharedIds, [
    collection.shared.triggers,
    collection.shared.character,
    ...(opts.wardrobeMode === "replace" ? [collection.shared.wardrobe] : []),
  ]);

  cloned.shared.triggers = tokensFromRaw(opts.triggersRaw, { kind: "manual" });
  cloned.shared.character = tokensFromRaw(opts.characterRaw, { kind: "manual" });
  if (opts.wardrobeMode === "replace") {
    cloned.shared.wardrobe = tokensFromRaw(opts.wardrobeRaw ?? "", { kind: "manual" });
  }

  const charLoraCtrl = findCharacterLoraControl(controls);
  const charStrCtrl = findCharacterStrengthControl(controls);
  const stripSceneKeys = new Set<string>(
    ["characterLora", "characterStrength", charLoraCtrl?.key, charStrCtrl?.key].filter(
      (k): k is string => Boolean(k),
    ),
  );

  const nextWorkflowParams: Record<string, JsonValue> = { ...(cloned.workflowParams ?? {}) };
  const loraKey = charLoraCtrl?.key ?? "characterLora";
  const cleanLora = opts.characterLora.trim();

  if (isNonEmptyModelName(cleanLora)) {
    nextWorkflowParams[loraKey] = cleanLora;
  } else if (charLoraCtrl) {
    nextWorkflowParams[loraKey] =
      charLoraCtrl.options?.includes("None") || charLoraCtrl.defaultValue === "None" ? "None" : "";
  } else {
    delete nextWorkflowParams[loraKey];
  }
  if (loraKey !== "characterLora") delete nextWorkflowParams["characterLora"];

  const defaultStrength =
    cloned.modelBinding.characterLora?.strength ??
    (typeof charStrCtrl?.defaultValue === "number" ? charStrCtrl.defaultValue : 1);
  const effectiveStrength = isFiniteNumber(opts.characterStrength) ? opts.characterStrength : defaultStrength;

  if (isFiniteNumber(opts.characterStrength)) {
    const strKey = charStrCtrl?.key ?? "characterStrength";
    nextWorkflowParams[strKey] = opts.characterStrength;
    if (strKey !== "characterStrength") delete nextWorkflowParams["characterStrength"];
  }

  cloned.workflowParams = nextWorkflowParams;
  cloned.modelBinding = {
    ...cloned.modelBinding,
    characterLora: isNonEmptyModelName(cleanLora) ? { name: cleanLora, strength: effectiveStrength } : undefined,
  };

  const ts = nowIso();
  let nextActiveSceneId: string | null = null;
  cloned.scenes = cloned.scenes.map((scene) => {
    const nextId = createUuid();
    if (scene.id === collection.activeSceneId) nextActiveSceneId = nextId;
    let nextWorkflow = scene.workflow;
    if (nextWorkflow) {
      const nextOverrides = { ...nextWorkflow.overrides };
      for (const key of stripSceneKeys) delete nextOverrides[key];
      nextWorkflow = { ...nextWorkflow, overrides: nextOverrides };
    }
    return {
      ...scene,
      id: nextId,
      override: {
        ...scene.override,
        suppressedTokenIds: scene.override.suppressedTokenIds.filter((id) => !removedSharedIds.has(id)),
      },
      workflow: nextWorkflow,
      updatedAt: ts,
    };
  });
  cloned.activeSceneId = nextActiveSceneId ?? cloned.scenes[0]?.id ?? null;
  return cloned;
}

export function buildRestoredRunScene(
  collection: PromptCollection,
  preset: PromptBasePreset | null,
  controls: readonly WorkflowControlField[],
  payload: RestoreRunPayload,
  t: Translate = defaultTranslate,
): PromptScene {
  const suppressedIds = new Set<string>();
  addTokenIds(suppressedIds, [
    ...(preset ? [preset.styleTokens, preset.negativeTokens] : []),
    collection.shared.triggers,
    collection.shared.style,
    collection.shared.character,
    collection.shared.wardrobe,
    collection.shared.negative,
  ]);

  const { byKey, byBinding } = indexControls(controls);
  const overrides: Record<string, ControlValue> = {};
  for (const [k, v] of Object.entries(payload.overrides ?? {})) {
    if (v === undefined || v === null) continue;
    const mappedCtrl = !byKey.has(k) ? byBinding.get(k) : undefined;
    const targetKey = mappedCtrl ? mappedCtrl.key : k;
    if (!(targetKey in overrides)) overrides[targetKey] = v;
  }

  const seedUsed = payload.seedUsed;
  const hasPinnedSeed = isFiniteNumber(seedUsed);
  if (isFiniteNumber(seedUsed)) {
    const seedCtrl = findWorkflowControl(controls, "seed");
    overrides[seedCtrl ? seedCtrl.key : "seed"] = seedUsed;
  }

  const inputAssets: Record<string, string> = {};
  for (const [k, sha] of Object.entries(payload.inputAssets ?? {})) {
    if (typeof sha === "string" && sha.trim()) {
      const mappedCtrl = !byKey.has(k) ? byBinding.get(k) : undefined;
      inputAssets[mappedCtrl ? mappedCtrl.key : k] = sha.trim();
    }
  }

  const rawTitle = payload.title.trim() || t("studio.runHistoryFallback");
  const compactTitle = rawTitle.length > 36 ? `${rawTitle.slice(0, 36)}…` : rawTitle;
  const prefix = t("studio.restoredRunPrefix");
  const title = compactTitle.startsWith(prefix) ? compactTitle : prefix + compactTitle;

  return {
    id: createUuid(),
    title,
    sections: [
      createSection(
        t("studio.restoredPrompt"),
        tokensFromRaw(payload.positive, { kind: "import", source: "history", field: "positive" }),
      ),
    ],
    override: {
      wardrobeMode: "replace",
      wardrobeTokens: [],
      suppressedTokenIds: [...suppressedIds],
    },
    negative: tokensFromRaw(payload.negative, { kind: "import", source: "history", field: "negative" }),
    workflow: {
      ...(payload.workflowName && payload.workflowName !== collection.workflowName
        ? { workflowName: payload.workflowName }
        : {}),
      overrides,
      inputAssets,
      randomSeed: !hasPinnedSeed,
      batchSize: isValidSceneBatchSize(payload.batchSize) ? payload.batchSize : 1,
    },
    updatedAt: nowIso(),
  };
}
