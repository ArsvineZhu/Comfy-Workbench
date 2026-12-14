import { Trash2 } from "lucide-react";
import type {
  CollectionShared, ControlField, PromptCollection, StoredPreset, TagEntry, WorkflowSummary,
} from "@comfy-workbench/protocol";
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, ExpandableField,
  Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider, cn,
} from "../../../ui";
import {
  appendUniqueTagTokens, canonicalTagName, splitCommaTags, type SharedLayerKey,
} from "../model/studioDocument";
import { shortModelLabel, useStudioText } from "../model/studioText";
import { applyControlPatchToCollection } from "../model/workflowBindings";
import { TagQuickAddInput } from "./TagQuickAddInput";

const NONE_OPTION = "__none__";

const SHARED_LAYER_SPECS: ReadonlyArray<{
  readonly key: SharedLayerKey;
  readonly labelKey: string;
  readonly enLabel: string;
  readonly hintKey: string;
  readonly enHint: string;
}> = [
  { key: "triggers", labelKey: "studio.triggerWords", enLabel: "Collection trigger words", hintKey: "studio.sharedTriggersHint", enHint: "LoRA or character-specific trigger words" },
  { key: "style", labelKey: "studio.collectionStyle", enLabel: "Collection style", hintKey: "studio.collectionStyleHint", enHint: "Override or extend the base preset style" },
  { key: "character", labelKey: "studio.characterTraits", enLabel: "Character traits", hintKey: "studio.sharedTraitsHint", enHint: "Persistent traits such as hair color, eye color, and build" },
  { key: "wardrobe", labelKey: "studio.defaultWardrobe", enLabel: "Default wardrobe", hintKey: "studio.sharedWardrobeHint", enHint: "Default outfit for the collection, overridable per scene" },
  { key: "negative", labelKey: "studio.collectionNegative", enLabel: "Collection negative tags", hintKey: "studio.collectionNegativeHint", enHint: "Always included in the negative prompt" },
];

export interface CollectionSharedDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly collection: PromptCollection;
  readonly presets: readonly StoredPreset[];
  readonly workflows: readonly WorkflowSummary[];
  readonly controls: readonly ControlField[];
  readonly checkpointChoices: readonly string[];
  readonly loraChoices: readonly string[];
  readonly translations: ReadonlyMap<string, TagEntry>;
  readonly onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  readonly onOpenPresets: () => void;
}

function mergeUniqueChoices(choices: readonly string[], current?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (current && current.trim() && current !== "None") {
    seen.add(current);
    out.push(current);
  }
  for (const item of choices) {
    if (item && item !== "None" && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function ModelSlotField({
  label,
  value,
  choices,
  placeholder,
  noneLabel,
  strength,
  strengthAriaLabel,
  onChangeName,
  onChangeStrength,
}: {
  readonly label: string;
  readonly value: string;
  readonly choices: readonly string[];
  readonly placeholder: string;
  readonly noneLabel: string;
  readonly strength?: number;
  readonly strengthAriaLabel?: string;
  readonly onChangeName: (next: string) => void;
  readonly onChangeStrength?: (next: number) => void;
}): React.JSX.Element {
  return (
    <div className="studio-form-field">
      <div className="studio-form-field__head">
        <span>{label}</span>
        {value && strength !== undefined ? <span className="font-mono text-[11px]">{strength.toFixed(2)}×</span> : null}
      </div>
      {choices.length > 0 ? (
        <Select value={value || NONE_OPTION} onValueChange={(v) => onChangeName(v === NONE_OPTION ? "" : v)}>
          <SelectTrigger>
            <SelectValue placeholder={noneLabel} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE_OPTION}>{noneLabel}</SelectItem>
            {choices.map((item) => (
              <SelectItem key={item} value={item}>{shortModelLabel(item) || item}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : (
        <Input
          value={value}
          onChange={(e) => onChangeName(e.target.value)}
          placeholder={placeholder}
          className="font-mono text-xs"
        />
      )}
      {value && strength !== undefined && onChangeStrength ? (
        <Slider
          value={strength}
          min={-1.5}
          max={2.0}
          step={0.05}
          aria-label={strengthAriaLabel ?? label}
          onValueChange={onChangeStrength}
        />
      ) : null}
    </div>
  );
}

export function CollectionSharedDrawer({
  open,
  onOpenChange,
  collection,
  presets,
  workflows,
  controls,
  checkpointChoices,
  loraChoices,
  translations,
  onChangeCollection,
  onOpenPresets,
}: CollectionSharedDrawerProps): React.JSX.Element {
  const { tr } = useStudioText();
  const ckptName = collection.modelBinding.checkpoint ?? "";
  const charLoraName = collection.modelBinding.characterLora?.name ?? "";
  const charLoraStrength = collection.modelBinding.characterLora?.strength ?? 1.0;
  const styleLoraName = collection.modelBinding.styleLora?.name ?? "";
  const styleLoraStrength = collection.modelBinding.styleLora?.strength ?? 1.0;
  const patchBindingControl = (patch: Record<string, unknown>) => {
    onChangeCollection((cur) =>
      applyControlPatchToCollection(cur, null, controls, patch, { scope: "collection" }),
    );
  };
  const handleAddSharedTags = (layer: keyof CollectionShared, raw: string, matched?: TagEntry) => {
    const additions = matched ? [raw] : splitCommaTags(raw);
    onChangeCollection((cur) => ({
      ...cur,
      shared: { ...cur.shared, [layer]: appendUniqueTagTokens(cur.shared[layer], additions) },
    }));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-shared-dialog">
        <DialogHeader>
          <DialogTitle>{tr("studio.collectionSettings", "Collection Shared Layer")}</DialogTitle>
          <DialogDescription>
            {tr("studio.inheritedContext", "Shared triggers, character traits, default wardrobe, and model bindings inherited across all scenes.")}
          </DialogDescription>
        </DialogHeader>
        <div className="studio-shared-dialog__body">
          <div className="studio-shared-dialog__top-grid">
            <div className="studio-form-field">
              <label htmlFor="studio-col-title">{tr("studio.collectionName", "Collection name")}</label>
              <Input
                id="studio-col-title"
                value={collection.title}
                onChange={(e) => onChangeCollection((cur) => ({ ...cur, title: e.target.value }))}
              />
            </div>
            <div className="studio-form-field">
              <div className="studio-form-field__head">
                <span>{tr("studio.basePreset", "Base preset")}</span>
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenPresets();
                  }}
                  className="studio-link-btn"
                >
                  {tr("studio.managePresets", "Manage presets")}
                </button>
              </div>
              <Select
                value={collection.basePresetId ?? NONE_OPTION}
                onValueChange={(val) =>
                  onChangeCollection((cur) => {
                    if (val === NONE_OPTION) {
                      const { basePresetId: _removed, ...rest } = cur;
                      return rest;
                    }
                    return { ...cur, basePresetId: val };
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder={tr("studio.noPreset", "No preset")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_OPTION}>{tr("studio.noPreset", "No preset")}</SelectItem>
                  {presets.map((sp) => (
                    <SelectItem key={sp.preset.id} value={sp.preset.id}>{sp.preset.title}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="studio-form-field">
              <span>{tr("studio.workflowDefault", "Default workflow")}</span>
              <Select
                value={collection.workflowName ?? NONE_OPTION}
                onValueChange={(val) =>
                  onChangeCollection((cur) => {
                    if (val === NONE_OPTION) {
                      const { workflowName: _removed, ...rest } = cur;
                      return rest;
                    }
                    return { ...cur, workflowName: val };
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder={tr("studio.automaticWorkflow", "Automatic workflow")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE_OPTION}>{tr("studio.automaticWorkflow", "Automatic workflow")}</SelectItem>
                  {workflows.map((wf) => (
                    <SelectItem key={wf.name} value={wf.name}>{wf.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="studio-model-binding-box">
            <ModelSlotField
              label={tr("studio.sharedCheckpoint", "Shared checkpoint")}
              value={ckptName}
              choices={mergeUniqueChoices(checkpointChoices, ckptName)}
              placeholder={tr("studio.selectCheckpoint", "Checkpoint filename…")}
              noneLabel={tr("studio.none", "None")}
              onChangeName={(next) => patchBindingControl({ checkpoint: next })}
            />
            <ModelSlotField
              label={tr("studio.characterLora", "Character LoRA")}
              value={charLoraName}
              choices={mergeUniqueChoices(loraChoices, charLoraName)}
              placeholder="character_lora.safetensors"
              noneLabel={tr("studio.none", "None")}
              strength={charLoraStrength}
              strengthAriaLabel={tr("studio.characterLoraWeight", "Character LoRA weight")}
              onChangeName={(next) => patchBindingControl({ characterLora: next })}
              onChangeStrength={(next) => patchBindingControl({ characterStrength: next })}
            />
            <ModelSlotField
              label={tr("studio.styleLora", "Style LoRA")}
              value={styleLoraName}
              choices={mergeUniqueChoices(loraChoices, styleLoraName)}
              placeholder="style_lora.safetensors"
              noneLabel={tr("studio.none", "None")}
              strength={styleLoraStrength}
              strengthAriaLabel={tr("studio.styleLoraWeight", "Style LoRA weight")}
              onChangeName={(next) => patchBindingControl({ styleLora: next })}
              onChangeStrength={(next) => patchBindingControl({ styleStrength: next })}
            />
          </div>
          <div className="studio-shared-layers-grid">
            {SHARED_LAYER_SPECS.map((spec) => {
              const tokens = collection.shared[spec.key];
              const layerLabel = tr(spec.labelKey, spec.enLabel);
              return (
                <div key={spec.key} className="studio-shared-layer-card">
                  <div className="studio-shared-layer-card__head">
                    <span className="studio-shared-layer-card__title">{layerLabel}</span>
                    <span className="studio-shared-layer-card__hint">{tr(spec.hintKey, spec.enHint)}</span>
                  </div>
                  {tokens.length > 0 ? (
                    <div className="studio-section-card__tokens">
                      {tokens.map((tok) => {
                        const dict = translations.get(canonicalTagName(tok.raw));
                        return (
                          <span
                            key={tok.id}
                            className={cn("studio-shared-token", !tok.enabled && "studio-shared-token--disabled")}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                onChangeCollection((cur) => ({
                                  ...cur,
                                  shared: {
                                    ...cur.shared,
                                    [spec.key]: cur.shared[spec.key].map((item) =>
                                      item.id === tok.id ? { ...item, enabled: !item.enabled } : item,
                                    ),
                                  },
                                }))
                              }
                              className="studio-shared-token__toggle"
                            >
                              <span className="font-mono">{tok.redacted ? "•••" : tok.raw}</span>
                              {dict?.zh && !tok.redacted ? <span className="studio-token-chip__zh">{dict.zh}</span> : null}
                            </button>
                            <button
                              type="button"
                              aria-label={`${tr("studio.deleteTag", "Delete tag")}: ${tok.raw}`}
                              onClick={() =>
                                onChangeCollection((cur) => ({
                                  ...cur,
                                  shared: {
                                    ...cur.shared,
                                    [spec.key]: cur.shared[spec.key].filter((item) => item.id !== tok.id),
                                  },
                                }))
                              }
                              className="studio-shared-token__remove"
                            >
                              <Trash2 className="h-2.5 w-2.5" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
                  <ExpandableField label={tr("studio.addToLayer", "Add to {layer}", { layer: layerLabel })}>
                    <TagQuickAddInput
                      placeholder={tr("studio.addToLayerPlaceholder", "Add to {layer}…", { layer: layerLabel })}
                      onAddRaw={(raw, matched) => handleAddSharedTags(spec.key, raw, matched)}
                    />
                  </ExpandableField>
                </div>
              );
            })}
          </div>
        </div>
        <DialogFooter>
          <Button size="sm" variant="primary" shape="pill" onClick={() => onOpenChange(false)}>
            {tr("studio.done", "Done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
