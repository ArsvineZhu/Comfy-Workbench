import type {
  ControlField,
  ModelBinding,
  PromptCollection,
  PromptScene,
  SceneWorkflowState,
} from "@comfy-workbench/protocol";
import { updateSceneInCollection } from "./studioDocument";

export type ControlGroupKey = "sampling" | "models" | "references" | "postprocess" | "other";
export type ControlLayerScope = "scene" | "collection";

const CONTROL_GROUP_ORDER: readonly ControlGroupKey[] = [
  "sampling",
  "models",
  "references",
  "postprocess",
  "other",
];

export const STUDIO_BATCH_COUNTS = [1, 2, 4] as const;

const SAMPLING_DEFAULT_KEYS = [
  "width",
  "height",
  "steps",
  "cfg",
  "denoise",
  "sampler_name",
  "scheduler",
] as const;

function normalizeControlGroup(rawGroup: string): ControlGroupKey {
  if (
    rawGroup === "sampling" ||
    rawGroup === "models" ||
    rawGroup === "references" ||
    rawGroup === "postprocess"
  ) {
    return rawGroup;
  }
  return "other";
}

export function groupWorkflowControls(
  controls: readonly ControlField[],
): ReadonlyArray<{ readonly group: ControlGroupKey; readonly fields: readonly ControlField[] }> {
  const buckets = new Map<ControlGroupKey, ControlField[]>();
  for (const field of controls) {
    const g = normalizeControlGroup(field.group);
    const list = buckets.get(g);
    if (list) {
      list.push(field);
    } else {
      buckets.set(g, [field]);
    }
  }
  return CONTROL_GROUP_ORDER.filter((g) => (buckets.get(g)?.length ?? 0) > 0).map((group) => ({
    group,
    fields: buckets.get(group) ?? [],
  }));
}

export function formatControlLabel(
  field: ControlField,
  locale: "zh-CN" | "en-US" = "zh-CN",
): string {
  const primary = locale === "en-US" ? field.labelEn : field.label;
  const fallback = locale === "en-US" ? field.label : field.labelEn;
  const cleaned = primary?.trim() || fallback?.trim() || field.nodeTitle.trim();
  return cleaned || field.inputName.trim() || field.key;
}

export function formatControlTooltip(
  field: ControlField,
  locale: "zh-CN" | "en-US" = "zh-CN",
): string {
  const parts: string[] = [];
  const counterpart = locale === "en-US" ? field.label?.trim() : field.labelEn?.trim();
  const shown = formatControlLabel(field, locale);
  if (counterpart && counterpart !== shown) {
    parts.push(counterpart);
  }
  const techId = field.bindingKey
    ? `${field.bindingKey} · ${field.key}`
    : `${field.nodeId}:${field.inputName}`;
  parts.push(techId);
  if (field.default !== undefined && field.default !== null && field.default !== "") {
    const defText =
      typeof field.default === "object" ? JSON.stringify(field.default) : String(field.default);
    parts.push(locale === "en-US" ? `Default: ${defText}` : `默认值: ${defText}`);
  }
  return parts.join("\n");
}

export function isControlDisabledByToggle(
  field: ControlField,
  controls: readonly ControlField[],
  effectiveControls: Record<string, unknown> | undefined,
  collection: PromptCollection | null,
  scene: PromptScene | null,
): boolean {
  if (!field.enabledBy) return false;
  const toggleField = controls.find((c) => c.key === field.enabledBy);
  if (toggleField) {
    return (
      resolveControlEffectiveValue(toggleField, effectiveControls, collection, scene) === false
    );
  }
  const raw = effectiveControls?.[field.enabledBy];
  return raw === false;
}

export function findWorkflowControl(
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

export function resolveControlEffectiveValue(
  field: ControlField,
  effectiveControls: Record<string, unknown> | undefined,
  collection: PromptCollection | null,
  scene: PromptScene | null,
): unknown {
  if (effectiveControls && field.key in effectiveControls) return effectiveControls[field.key];
  const sceneOv = scene?.workflow.overrides;
  if (sceneOv) {
    if (field.key in sceneOv) return sceneOv[field.key];
    if (field.bindingKey && field.bindingKey in sceneOv) return sceneOv[field.bindingKey];
    if (field.inputName in sceneOv) return sceneOv[field.inputName];
  }
  const colOv = collection?.workflowDefault.overrides;
  if (colOv) {
    if (field.key in colOv) return colOv[field.key];
    if (field.bindingKey && field.bindingKey in colOv) return colOv[field.bindingKey];
    if (field.inputName in colOv) return colOv[field.inputName];
  }
  if (collection) {
    if (field.bindingKey === "checkpoint" && collection.modelBinding.checkpoint) {
      return collection.modelBinding.checkpoint;
    }
    if (field.bindingKey === "characterLora" && collection.modelBinding.characterLora?.name) {
      return collection.modelBinding.characterLora.name;
    }
    if (field.bindingKey === "characterStrength" && collection.modelBinding.characterLora) {
      return collection.modelBinding.characterLora.strength;
    }
    if (field.bindingKey === "styleLora" && collection.modelBinding.styleLora?.name) {
      return collection.modelBinding.styleLora.name;
    }
    if (field.bindingKey === "styleStrength" && collection.modelBinding.styleLora) {
      return collection.modelBinding.styleLora.strength;
    }
  }
  return field.default ?? "";
}

export function resolveEffectiveInputAssets(
  collection: PromptCollection | null,
  scene: PromptScene | null,
  controls: readonly ControlField[],
): Record<string, string> {
  const merged: Record<string, string> = {};
  const assignFrom = (source: Record<string, string> | undefined) => {
    if (!source) return;
    for (const [k, sha] of Object.entries(source)) {
      if (!sha || !sha.trim()) continue;
      merged[k] = sha;
      const matched = findWorkflowControl(controls, k);
      if (matched) {
        merged[matched.key] = sha;
        if (matched.bindingKey) {
          merged[matched.bindingKey] = sha;
        }
      }
    }
  };
  assignFrom(collection?.workflowDefault.inputAssets);
  assignFrom(scene?.workflow.inputAssets);
  return merged;
}

export function resolveMergedOverridesForSubmit(
  collection: PromptCollection | null,
  scene: PromptScene | null,
): Record<string, unknown> {
  return { ...(collection?.workflowDefault.overrides ?? {}), ...(scene?.workflow.overrides ?? {}) };
}

export function resolveDisplayAspectRatio(
  controls: readonly ControlField[],
  effectiveControls: Record<string, unknown> | undefined,
  collection: PromptCollection | null,
  scene: PromptScene | null,
): number {
  const wCtrl = findWorkflowControl(controls, "width");
  const hCtrl = findWorkflowControl(controls, "height");
  const rawW = wCtrl
    ? resolveControlEffectiveValue(wCtrl, effectiveControls, collection, scene)
    : effectiveControls?.["width"];
  const rawH = hCtrl
    ? resolveControlEffectiveValue(hCtrl, effectiveControls, collection, scene)
    : effectiveControls?.["height"];
  const w = Number(rawW);
  const h = Number(rawH);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1;
  return Math.min(2.2, Math.max(0.45, w / h));
}

function patchWorkflowState(
  state: SceneWorkflowState,
  overridesPatch: Record<string, unknown>,
  assetPatch?: Record<string, string | null>,
): SceneWorkflowState {
  const nextOverrides: Record<string, unknown> = { ...(state.overrides ?? {}) };
  for (const [k, val] of Object.entries(overridesPatch)) {
    if (val === undefined) {
      delete nextOverrides[k];
    } else {
      nextOverrides[k] = val;
    }
  }
  const nextAssets: Record<string, string> = { ...(state.inputAssets ?? {}) };
  if (assetPatch) {
    for (const [k, sha] of Object.entries(assetPatch)) {
      if (!sha) {
        delete nextAssets[k];
      } else {
        nextAssets[k] = sha;
      }
    }
  }
  return { overrides: nextOverrides, inputAssets: nextAssets };
}

function updateModelBindingFromPatch(
  binding: ModelBinding,
  controls: readonly ControlField[],
  patch: Record<string, unknown>,
): ModelBinding {
  let next: ModelBinding = { ...binding };
  for (const [rawKey, val] of Object.entries(patch)) {
    const ctrl = findWorkflowControl(controls, rawKey);
    const bKey = ctrl?.bindingKey ?? rawKey;
    if (bKey === "checkpoint") {
      const str = String(val ?? "").trim();
      if (str && str !== "None") {
        next = { ...next, checkpoint: str };
      } else {
        const { checkpoint: _removed, ...rest } = next;
        next = rest;
      }
    } else if (bKey === "characterLora") {
      const str = String(val ?? "").trim();
      if (str && str !== "None") {
        next = {
          ...next,
          characterLora: { name: str, strength: next.characterLora?.strength ?? 1.0 },
        };
      } else {
        const { characterLora: _removed, ...rest } = next;
        next = rest;
      }
    } else if (bKey === "characterStrength" && typeof val === "number" && Number.isFinite(val)) {
      if (next.characterLora) {
        next = { ...next, characterLora: { ...next.characterLora, strength: val } };
      }
    } else if (bKey === "styleLora") {
      const str = String(val ?? "").trim();
      if (str && str !== "None") {
        next = { ...next, styleLora: { name: str, strength: next.styleLora?.strength ?? 1.0 } };
      } else {
        const { styleLora: _removed, ...rest } = next;
        next = rest;
      }
    } else if (bKey === "styleStrength" && typeof val === "number" && Number.isFinite(val)) {
      if (next.styleLora) {
        next = { ...next, styleLora: { ...next.styleLora, strength: val } };
      }
    }
  }
  return next;
}

export function applyControlPatchToCollection(
  collection: PromptCollection,
  sceneId: string | null,
  controls: readonly ControlField[],
  patch: Record<string, unknown>,
  options?: {
    scope?: ControlLayerScope;
    assetPatch?: Record<string, string | null>;
  },
): PromptCollection {
  const scope = options?.scope ?? "scene";
  if (scope === "collection" || !sceneId) {
    return {
      ...collection,
      modelBinding: updateModelBindingFromPatch(collection.modelBinding, controls, patch),
      workflowDefault: patchWorkflowState(collection.workflowDefault, patch, options?.assetPatch),
    };
  }
  return updateSceneInCollection(collection, sceneId, (scene) => ({
    ...scene,
    workflow: patchWorkflowState(scene.workflow, patch, options?.assetPatch),
  }));
}

export function promoteSceneControlToCollection(
  collection: PromptCollection,
  sceneId: string | null,
  controls: readonly ControlField[],
  key: string,
): PromptCollection {
  if (!sceneId) return collection;
  const scene = collection.scenes.find((s) => s.id === sceneId);
  if (!scene) return collection;
  const field = findWorkflowControl(controls, key);
  const candidateKeys = [key, field?.bindingKey, field?.inputName].filter((k): k is string =>
    Boolean(k),
  );
  let promotedVal: unknown;
  for (const k of candidateKeys) {
    if (scene.workflow.overrides && k in scene.workflow.overrides) {
      promotedVal = scene.workflow.overrides[k];
      break;
    }
  }
  if (promotedVal === undefined) return collection;
  const clearPatch: Record<string, unknown> = {};
  for (const k of candidateKeys) {
    clearPatch[k] = undefined;
  }
  const withPromoted = applyControlPatchToCollection(
    collection,
    null,
    controls,
    { [key]: promotedVal },
    { scope: "collection" },
  );
  return updateSceneInCollection(withPromoted, sceneId, (sc) => ({
    ...sc,
    workflow: patchWorkflowState(sc.workflow, clearPatch),
  }));
}

export function resetControlOverrideAtLayer(
  collection: PromptCollection,
  sceneId: string | null,
  controls: readonly ControlField[],
  key: string,
  layer: ControlLayerScope,
): PromptCollection {
  const field = findWorkflowControl(controls, key);
  const candidateKeys = [key, field?.bindingKey, field?.inputName].filter((k): k is string =>
    Boolean(k),
  );
  const clearPatch: Record<string, unknown> = {};
  const clearAssets: Record<string, null> = {};
  for (const k of candidateKeys) {
    clearPatch[k] = undefined;
    clearAssets[k] = null;
  }
  if (layer === "scene" && sceneId) {
    return updateSceneInCollection(collection, sceneId, (sc) => ({
      ...sc,
      workflow: patchWorkflowState(sc.workflow, clearPatch, clearAssets),
    }));
  }
  let nextBinding = { ...collection.modelBinding };
  const bKey = field?.bindingKey ?? key;
  if (bKey === "checkpoint") {
    const { checkpoint: _c, ...rest } = nextBinding;
    nextBinding = rest;
  } else if (bKey === "characterLora" || bKey === "characterStrength") {
    const { characterLora: _c, ...rest } = nextBinding;
    nextBinding = rest;
  } else if (bKey === "styleLora" || bKey === "styleStrength") {
    const { styleLora: _s, ...rest } = nextBinding;
    nextBinding = rest;
  }
  return {
    ...collection,
    modelBinding: nextBinding,
    workflowDefault: patchWorkflowState(collection.workflowDefault, clearPatch, clearAssets),
  };
}

export function buildSamplingDefaultsPatch(
  controls: readonly ControlField[],
  effectiveControls: Record<string, unknown> | undefined,
  collection: PromptCollection | null,
  scene: PromptScene | null,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const name of SAMPLING_DEFAULT_KEYS) {
    const ctrl = findWorkflowControl(controls, name);
    if (!ctrl) continue;
    const val = resolveControlEffectiveValue(ctrl, effectiveControls, collection, scene);
    if (val !== undefined && val !== "") {
      patch[ctrl.key] = val;
    }
  }
  return patch;
}
