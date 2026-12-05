import { Sliders, Trash2, Users } from "lucide-react";
import type { ControlValue } from "@/api/history";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { cn, shortModelName } from "@/lib/utils";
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
import { QuickAddInput } from "./QuickAddInput";

interface CollectionBaseEditorProps {
  collection: PromptCollection;
  presets: PresetSummary[];
  workflows: WorkflowSummary[];
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  translations: ReadonlyMap<string, string | null>;
  onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  onPatchModelValues: (patch: Record<string, ControlValue>) => void;
  onOpenPresets: () => void;
  onOpenSwapCharacter: () => void;
}

const SHARED_LAYERS: Array<{ key: keyof CollectionShared; label: string; hint: string }> = [
  { key: "triggers", label: "触发词", hint: "LoRA / 角色专属触发词" },
  { key: "style", label: "合集画风", hint: "覆盖或补充基底预设画风" },
  { key: "character", label: "角色特征", hint: "发色、瞳色、体型等稳定设定" },
  { key: "wardrobe", label: "常驻服装", hint: "合集默认衣装，可在场景中覆盖" },
  { key: "negative", label: "合集负面词", hint: "始终并入负向提示词" },
];

export function CollectionBaseEditor({
  collection,
  presets,
  workflows,
  controls,
  values,
  translations,
  onChangeCollection,
  onPatchModelValues,
  onOpenPresets,
  onOpenSwapCharacter,
}: CollectionBaseEditorProps) {
  const ckptCtrl = findCheckpointControl(controls);
  const charLoraCtrl = findCharacterLoraControl(controls);
  const charStrCtrl = findCharacterStrengthControl(controls);
  const styleLoraCtrl = findStyleLoraControl(controls);
  const styleStrCtrl = findStyleStrengthControl(controls);

  const currentCkpt = ckptCtrl ? String(values[ckptCtrl.key] ?? ckptCtrl.defaultValue ?? "") : "";
  const currentCharLora = charLoraCtrl ? String(values[charLoraCtrl.key] ?? charLoraCtrl.defaultValue ?? "") : "";
  const currentCharStr = charStrCtrl ? String(values[charStrCtrl.key] ?? charStrCtrl.defaultValue ?? 1) : "";
  const currentStyleLora = styleLoraCtrl ? String(values[styleLoraCtrl.key] ?? styleLoraCtrl.defaultValue ?? "") : "";
  const currentStyleStr = styleStrCtrl ? String(values[styleStrCtrl.key] ?? styleStrCtrl.defaultValue ?? 1) : "";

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
  const charLoraOptions = optionListWithCurrent(charLoraCtrl?.options, currentCharLora);
  const styleLoraOptions = optionListWithCurrent(styleLoraCtrl?.options, currentStyleLora);
  const hasSharedModels = Boolean(ckptCtrl || charLoraCtrl || styleLoraCtrl);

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
    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1.5 shadow-[var(--shadow-card)]">
      <Disclosure
        defaultOpen={false}
        title={
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
            <Sliders className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>合集设定与共享层</span>
          </span>
        }
        badge={
          <span className="text-[11px] text-[var(--fg-muted)]">
            {presets.find((p) => p.id === collection.basePresetId)?.title ?? "无基底预设"}
          </span>
        }
        action={
          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={onOpenSwapCharacter}>
            <Users className="h-3 w-3" />
            换角色复制
          </Button>
        }
      >
        <div className="space-y-3 pt-1">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">合集名称</label>
              <Input
                value={collection.title}
                onChange={(e) => onChangeCollection((cur) => ({ ...cur, title: e.target.value }))}
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-medium text-[var(--fg-secondary)]">基底预设</label>
                <button
                  type="button"
                  onClick={onOpenPresets}
                  className="text-[11px] text-[var(--geist-blue)] hover:underline cursor-pointer"
                >
                  管理预设
                </button>
              </div>
              <Select
                value={collection.basePresetId ?? "__none__"}
                onValueChange={(val) =>
                  onChangeCollection((cur) => ({ ...cur, basePresetId: val === "__none__" ? null : val }))
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="不使用预设" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">不使用预设</SelectItem>
                  {presets.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">默认工作流</label>
              <Select
                value={collection.workflowName ?? "__auto__"}
                onValueChange={(val) =>
                  onChangeCollection((cur) => ({ ...cur, workflowName: val === "__auto__" ? null : val }))
                }
              >
                <SelectTrigger>
                  <SelectValue placeholder="跟随右侧选择" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__auto__">跟随右侧选择</SelectItem>
                  {workflows.map((wf) => (
                    <SelectItem key={wf.name} value={wf.name}>
                      {wf.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {hasSharedModels ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/40 p-2.5">
              {ckptCtrl ? (
                <div className="space-y-1 min-w-0">
                  <label className="text-[11px] font-medium text-[var(--fg-secondary)]">共享底模</label>
                  {ckptOptions.length > 0 ? (
                    <Select
                      value={currentCkpt || "__none__"}
                      onValueChange={(val) =>
                        onPatchModelValues({ [ckptCtrl.key]: val === "__none__" ? "" : val })
                      }
                    >
                      <SelectTrigger className="h-7 text-[11px]">
                        <SelectValue placeholder="选择底模" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">未指定</SelectItem>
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

              {charLoraCtrl ? (
                <div className="space-y-1 min-w-0">
                  <label className="text-[11px] font-medium text-[var(--fg-secondary)]">角色 LoRA</label>
                  <div className="flex items-center gap-1.5">
                    <div className="min-w-0 flex-1">
                      <Select
                        value={currentCharLora && currentCharLora !== "None" ? currentCharLora : "__none__"}
                        onValueChange={(val) =>
                          onPatchModelValues({
                            [charLoraCtrl.key]:
                              val === "__none__" ? (charLoraCtrl.options?.includes("None") ? "None" : "") : val,
                          })
                        }
                      >
                        <SelectTrigger className="h-7 text-[11px]">
                          <SelectValue placeholder="不使用" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__">不使用</SelectItem>
                          {charLoraOptions.map((opt) => (
                            <SelectItem key={opt} value={opt}>
                              {shortModelName(opt) || opt}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {charStrCtrl ? (
                      <Input
                        type="number"
                        step={0.05}
                        min={-2}
                        max={2}
                        title="角色 LoRA 权重"
                        value={currentCharStr}
                        onChange={(e) => {
                          const num = Number(e.target.value);
                          if (Number.isFinite(num)) {
                            onPatchModelValues({ [charStrCtrl.key]: num });
                          }
                        }}
                        className="h-7 w-16 shrink-0 tabular-mono text-[11px]"
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}

              {styleLoraCtrl ? (
                <div className="space-y-1 min-w-0">
                  <label className="text-[11px] font-medium text-[var(--fg-secondary)]">画风 LoRA</label>
                  <div className="flex items-center gap-1.5">
                    <div className="min-w-0 flex-1">
                      <Select
                        value={currentStyleLora && currentStyleLora !== "None" ? currentStyleLora : "__none__"}
                        onValueChange={(val) =>
                          onPatchModelValues({
                            [styleLoraCtrl.key]:
                              val === "__none__" ? (styleLoraCtrl.options?.includes("None") ? "None" : "") : val,
                          })
                        }
                      >
                        <SelectTrigger className="h-7 text-[11px]">
                          <SelectValue placeholder="不使用" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none__">不使用</SelectItem>
                          {styleLoraOptions.map((opt) => (
                            <SelectItem key={opt} value={opt}>
                              {shortModelName(opt) || opt}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    {styleStrCtrl ? (
                      <Input
                        type="number"
                        step={0.05}
                        min={-2}
                        max={2}
                        title="画风 LoRA 权重"
                        value={currentStyleStr}
                        onChange={(e) => {
                          const num = Number(e.target.value);
                          if (Number.isFinite(num)) {
                            onPatchModelValues({ [styleStrCtrl.key]: num });
                          }
                        }}
                        className="h-7 w-16 shrink-0 tabular-mono text-[11px]"
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}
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
                    <span className="font-medium text-[var(--fg-primary)]">{layer.label}</span>
                    <InfoTip text={layer.hint} />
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
                                    [layer.key]: cur.shared[layer.key].map((t) =>
                                      t.id === token.id ? { ...t, enabled: !t.enabled } : t,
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
                                    [layer.key]: cur.shared[layer.key].filter((t) => t.id !== token.id),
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
                  <QuickAddInput
                    placeholder={`添加到 ${layer.label}…`}
                    onAddRaw={(raw, fromSearch) => addShared(layer.key, raw, fromSearch)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </Disclosure>
    </div>
  );
}
