import { useEffect, useId, useState } from "react";
import { Trash2 } from "lucide-react";
import type { ControlValue } from "@/api/history";
import { Button } from "@/components/ui/button";
import { DialogClose } from "@/components/ui/dialog";
import { ExpandableField } from "@/components/ui/expandable-field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n, type MessageKey } from "@/i18n";
import { cn, errorMessage, shortModelName } from "@/lib/utils";
import type {
  CollectionShared,
  PresetSummary,
  PromptCollection,
} from "@/studio/contracts/document";
import type { WorkflowControlField, WorkflowSummary } from "@/studio/contracts/workflow";
import { createToken, tokensFromRaw } from "@/studio/document/model";
import { stripWeightFromRaw } from "@/studio/document/raw";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";
import {
  findCharacterLoraControl,
  findCharacterStrengthControl,
  findCheckpointControl,
  findStyleLoraControl,
  findStyleStrengthControl,
} from "@/studio/lib/workflowControls";
import { applyWorkflowPatchToCollection, resolveEffectiveWorkflowValues } from "@/studio/lib/workflowState";
import { QuickAddInput } from "./QuickAddInput";

interface CollectionBaseEditorProps {
  collection: PromptCollection;
  presets: PresetSummary[];
  workflows: WorkflowSummary[];
  getControlsForWorkflow: (workflowName: string) => Promise<WorkflowControlField[]>;
  translations: ReadonlyMap<string, string | null>;
  onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  onOpenPresets: () => void;
}

const SHARED_LAYERS: Array<{ key: keyof CollectionShared; label: MessageKey; hint: MessageKey }> = [
  { key: "triggers", label: "studio.triggerWords", hint: "studio.sharedTriggersHint" },
  { key: "style", label: "studio.collectionStyle", hint: "studio.collectionStyleHint" },
  { key: "character", label: "studio.characterTraits", hint: "studio.sharedTraitsHint" },
  { key: "wardrobe", label: "studio.defaultWardrobe", hint: "studio.sharedWardrobeHint" },
  { key: "negative", label: "studio.collectionNegative", hint: "studio.collectionNegativeHint" },
];

export function CollectionBaseEditor({
  collection,
  presets,
  workflows,
  getControlsForWorkflow,
  translations,
  onChangeCollection,
  onOpenPresets,
}: CollectionBaseEditorProps) {
  const { t } = useI18n();
  const workflowName = collection.workflowName ?? workflows[0]?.name ?? "";
  const [schema, setSchema] = useState<{ name: string; controls: WorkflowControlField[]; error?: string }>();
  useEffect(() => {
    let cancelled = false;
    if (workflowName) {
      void getControlsForWorkflow(workflowName).then(
        (controls) => { if (!cancelled) setSchema({ name: workflowName, controls }); },
        (err) => { if (!cancelled) setSchema({ name: workflowName, controls: [], error: errorMessage(err) }); },
      );
    }
    return () => { cancelled = true; };
  }, [getControlsForWorkflow, workflowName]);

  const currentSchema = schema?.name === workflowName ? schema : undefined;
  const controls = currentSchema?.controls ?? [];
  const { values } = resolveEffectiveWorkflowValues(controls, collection, null);
  const onPatchModelValues = (patch: Record<string, ControlValue>) =>
    onChangeCollection((cur) => applyWorkflowPatchToCollection(cur, null, controls, patch, {
      targetScope: "collection",
      preserveSceneOverrides: true,
    }));

  const ckptCtrl = findCheckpointControl(controls);
  const loraFieldId = useId();
  const loraSlots = [
    {
      model: findCharacterLoraControl(controls),
      weight: findCharacterStrengthControl(controls),
      label: t("studio.characterLora"),
      weightLabel: t("studio.characterLoraWeight"),
      wash: false,
    },
    {
      model: findStyleLoraControl(controls),
      weight: findStyleStrengthControl(controls),
      label: t("studio.styleLora"),
      weightLabel: t("studio.styleLoraWeight"),
      wash: false,
    },
    {
      model: controls.find((control) => control.bindingKey === "washLora"),
      weight: controls.find((control) => control.bindingKey === "washStrengthModel"),
      label: t("studio.washLora"),
      weightLabel: t("studio.washLoraWeight"),
      wash: true,
    },
  ];
  const currentCkpt = ckptCtrl ? String(values[ckptCtrl.key] ?? ckptCtrl.defaultValue ?? "") : "";

  const optionListWithCurrent = (options: readonly string[] | undefined, current: string): string[] => {
    const seen = new Set<string>();
    const list: string[] = [];
    if (current && current !== "None" && !seen.has(current)) {
      seen.add(current);
      list.push(current);
    }
    for (const opt of options ?? []) {
      if (opt && opt !== "None" && !seen.has(opt)) {
        seen.add(opt);
        list.push(opt);
      }
    }
    return list;
  };

  const ckptOptions = optionListWithCurrent(ckptCtrl?.options, currentCkpt);
  const hasSharedModels = Boolean(ckptCtrl || loraSlots.some((slot) => slot.model));

  const addShared = (layer: keyof CollectionShared, raw: string, fromSearch?: TagCandidate) => {
    const items = fromSearch
      ? [createToken(raw, { kind: "search", provider: "keyword", query: raw })]
      : tokensFromRaw(raw, { kind: "manual" });
    if (items.length === 0) {
      return;
    }
    onChangeCollection((cur) => ({
      ...cur,
      shared: {
        ...cur.shared,
        [layer]: [...cur.shared[layer], ...items],
      },
    }));
  };

  return (
    <div className="space-y-3 pt-1">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <div className="space-y-1">
          <label htmlFor="collection-settings-title" className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.collectionName")}</label>
          <Input id="collection-settings-title"
            value={collection.title}
            onChange={(e) => onChangeCollection((cur) => ({ ...cur, title: e.target.value }))}
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.basePreset")}</label>
            <DialogClose asChild>
              <button type="button" onClick={onOpenPresets}
                className="text-[11px] text-[var(--geist-blue)] hover:underline cursor-pointer">
                {t("studio.managePresets")}
              </button>
            </DialogClose>
          </div>
          <Select
            value={collection.basePresetId ?? "__none__"}
            onValueChange={(val) =>
              onChangeCollection((cur) => ({ ...cur, basePresetId: val === "__none__" ? null : val }))
            }
          >
            <SelectTrigger>
              <SelectValue placeholder={t("studio.noPreset")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">{t("studio.noPreset")}</SelectItem>
              {presets.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.workflowDefault")}</label>
          <Select
            value={collection.workflowName ?? "__auto__"}
            onValueChange={(val) =>
              onChangeCollection((cur) => ({ ...cur, workflowName: val === "__auto__" ? null : val }))
            }
          >
            <SelectTrigger>
              <SelectValue placeholder={t("studio.automaticWorkflow")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__auto__">{t("studio.automaticWorkflow")}</SelectItem>
              {workflows.map((wf) => (
                <SelectItem key={wf.name} value={wf.name}>
                  {wf.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {currentSchema?.error ? <p role="alert" className="text-xs text-[var(--geist-red)]">{currentSchema.error}</p> : null}

      {hasSharedModels ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/40 p-2.5">
          {ckptCtrl ? (
            <div className="space-y-1 min-w-0">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.sharedCheckpoint")}</label>
              {ckptOptions.length > 0 ? (
                <Select
                  value={currentCkpt || "__none__"}
                  onValueChange={(val) =>
                    onPatchModelValues({ [ckptCtrl.key]: val === "__none__" ? "" : val })
                  }
                >
                  <SelectTrigger className="h-7 text-[11px]">
                    <SelectValue placeholder={t("studio.selectCheckpoint")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">{t("studio.notSet")}</SelectItem>
                    {ckptOptions.map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        {shortModelName(opt) || opt}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  value={currentCkpt}
                  onChange={(e) => onPatchModelValues({ [ckptCtrl.key]: e.target.value })}
                  className="h-7 font-mono text-[11px]"
                />
              )}
            </div>
          ) : null}

          {loraSlots.map(({ model, weight, label, weightLabel, wash }, index) => {
            if (!model) {
              return null;
            }
            const id = `${loraFieldId}-${index}`;
            const hintId = `${id}-hint`;
            const current = String(values[model.key] ?? model.defaultValue ?? "");
            const options = optionListWithCurrent(model.options, current);
            const canClear = !wash || model.options?.includes("None");
            return (
              <div key={model.key} className="min-w-0 space-y-1">
                <label htmlFor={id} className="text-[11px] font-medium text-[var(--fg-secondary)]">{label}</label>
                <div className="flex items-center gap-1.5">
                  <div className="min-w-0 flex-1">
                    {wash && !model.options?.length ? (
                      <Input
                        id={id}
                        aria-describedby={hintId}
                        value={current}
                        onChange={(e) => onPatchModelValues({ [model.key]: e.target.value })}
                        className="h-7 font-mono text-[11px]"
                      />
                    ) : (
                      <Select
                        value={current && current !== "None" ? current : canClear ? "__none__" : ""}
                        onValueChange={(value) => onPatchModelValues({
                          [model.key]: value === "__none__" ? (model.options?.includes("None") ? "None" : "") : value,
                        })}
                      >
                        <SelectTrigger id={id} aria-describedby={wash ? hintId : undefined} className="h-7 text-[11px]">
                          <SelectValue placeholder={t(wash ? "studio.selectWashLora" : "studio.none")} />
                        </SelectTrigger>
                        <SelectContent>
                          {canClear ? <SelectItem value="__none__">{t("studio.none")}</SelectItem> : null}
                          {options.map((option) => (
                            <SelectItem key={option} value={option}>
                              {shortModelName(option) || option}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                  {weight ? (
                    <Input
                      type="number"
                      step={weight.step ?? 0.05}
                      min={wash ? weight.min : -2}
                      max={wash ? weight.max : 2}
                      aria-label={weightLabel}
                      title={weightLabel}
                      value={String(values[weight.key] ?? weight.defaultValue ?? 1)}
                      onChange={(e) => {
                        const amount = e.target.valueAsNumber;
                        if (Number.isFinite(amount) && (!wash || e.target.validity.valid)) {
                          onPatchModelValues({ [weight.key]: amount });
                        }
                      }}
                      className="h-7 w-16 shrink-0 tabular-mono text-[11px]"
                    />
                  ) : null}
                </div>
                {wash ? <p id={hintId} className="text-[10px] text-[var(--fg-muted)]">{t("studio.washLoraHint")}</p> : null}
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        {SHARED_LAYERS.map((layer) => {
          const tokens = collection.shared[layer.key];
          return (
            <div
              key={layer.key}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 p-2.5 space-y-2"
            >
              <div className="flex items-center gap-1 text-[11px]">
                <span className="font-medium text-[var(--fg-primary)]">{t(layer.label)}</span>
                <InfoTip text={t(layer.hint)} />
              </div>
              {tokens.length > 0 ? (
                <div className="flex flex-wrap gap-1">
                  {tokens.map((token) => {
                    const tr = translations.get(stripWeightFromRaw(token.raw));
                    return (
                      <span
                        key={token.id}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px]",
                          !token.enabled && "opacity-55 line-through",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            onChangeCollection((cur) => ({
                              ...cur,
                              shared: {
                                ...cur.shared,
                                [layer.key]: cur.shared[layer.key].map((tok) =>
                                  tok.id === token.id ? { ...tok, enabled: !tok.enabled } : tok,
                                ),
                              },
                            }))
                          }
                          className="font-mono cursor-pointer"
                        >
                          {token.raw}
                        </button>
                        {tr ? <span className="text-[10px] text-[var(--fg-muted)]">{tr}</span> : null}
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="h-4 w-4 p-0 text-[var(--fg-muted)] hover:text-[var(--geist-red)]"
                          onClick={() =>
                            onChangeCollection((cur) => ({
                              ...cur,
                              shared: {
                                ...cur.shared,
                                [layer.key]: cur.shared[layer.key].filter((tok) => tok.id !== token.id),
                              },
                            }))
                          }
                        >
                          <Trash2 className="h-2.5 w-2.5" />
                        </Button>
                      </span>
                    );
                  })}
                </div>
              ) : null}
              <ExpandableField label={t("studio.addToLayer", { layer: t(layer.label) })}>
                <QuickAddInput
                  placeholder={t("studio.addToLayerPlaceholder", { layer: t(layer.label) })}
                  onAddRaw={(raw, fromSearch) => addShared(layer.key, raw, fromSearch)}
                />
              </ExpandableField>
            </div>
          );
        })}
      </div>
    </div>
  );
}
