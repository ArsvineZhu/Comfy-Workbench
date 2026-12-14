import { Layers, Pin, RotateCcw } from "lucide-react";
import type { ControlField, PromptCollection, PromptScene, WorkflowSummary } from "@comfy-workbench/protocol";
import {
  Badge, Button, Disclosure, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Slider,
  Switch,
} from "../../../ui";
import { formatProvenanceLayer, shortModelLabel, useStudioText } from "../model/studioText";
import {
  formatControlLabel, groupWorkflowControls, resolveControlEffectiveValue, type ControlGroupKey,
  type ControlLayerScope,
} from "../model/workflowBindings";
import { WorkflowImageInputCard } from "./WorkflowImageInputCard";

const GROUP_META: Readonly<
  Record<ControlGroupKey, { readonly key: string; readonly en: string; readonly zh: string }>
> = {
  sampling: { key: "studio.samplingAndSize", en: "Sampler and dimensions", zh: "采样器与尺寸" },
  models: { key: "studio.modelsAndLora", en: "Models and LoRAs", zh: "模型与 LoRA" },
  references: { key: "studio.referencePose", en: "References and pose", zh: "参考与姿态控制" },
  postprocess: { key: "studio.upscaleAndRefine", en: "Upscale and refinement", zh: "高清放大与精修" },
  other: { key: "studio.otherControls", en: "Other node parameters", zh: "其他节点参数" },
};

export interface WorkflowInspectorPanelProps {
  readonly workflows: readonly WorkflowSummary[];
  readonly workflowName: string;
  readonly controls: readonly ControlField[];
  readonly effectiveControls: Record<string, unknown>;
  readonly controlProvenance: Record<string, string>;
  readonly inputAssets: Record<string, string>;
  readonly collection: PromptCollection | null;
  readonly scene: PromptScene | null;
  readonly checkpointChoices: readonly string[];
  readonly loraChoices: readonly string[];
  readonly randomSeed: boolean;
  readonly pinnedSeed: number | null;
  readonly onSelectWorkflow: (name: string) => void;
  readonly onChangeRandomSeed: (random: boolean) => void;
  readonly onChangePinnedSeed: (seed: number | null) => void;
  readonly onPatchControl: (key: string, value: unknown) => void;
  readonly onPatchImage: (key: string, filename: string, sha256: string | null) => void;
  readonly onPromoteToCollection: (key: string) => void;
  readonly onResetOverride: (key: string, layer: ControlLayerScope) => void;
  readonly onSaveSamplingDefaults: () => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

function resolveEnumChoices(
  field: ControlField,
  currentValue: string,
  checkpointChoices: readonly string[],
  loraChoices: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (item: string) => {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (currentValue) push(currentValue);
  for (const choice of field.choices ?? []) {
    push(choice);
  }
  const bKey = field.bindingKey ?? field.inputName;
  if (bKey === "checkpoint" || bKey === "ckpt_name") {
    for (const c of checkpointChoices) push(c);
  } else if (
    bKey === "characterLora" ||
    bKey === "styleLora" ||
    bKey === "washLora" ||
    field.inputName === "lora_name"
  ) {
    for (const l of loraChoices) push(l);
  }
  return out;
}

export function WorkflowInspectorPanel({
  workflows,
  workflowName,
  controls,
  effectiveControls,
  controlProvenance,
  inputAssets,
  collection,
  scene,
  checkpointChoices,
  loraChoices,
  randomSeed,
  pinnedSeed,
  onSelectWorkflow,
  onChangeRandomSeed,
  onChangePinnedSeed,
  onPatchControl,
  onPatchImage,
  onPromoteToCollection,
  onResetOverride,
  onSaveSamplingDefaults,
  onNotify,
}: WorkflowInspectorPanelProps): React.JSX.Element {
  const { tr } = useStudioText();
  const grouped = groupWorkflowControls(controls);
  const currentWfSummary = workflows.find((w) => w.name === workflowName);
  const renderProvenanceControl = (field: ControlField) => {
    const prov = controlProvenance[field.key] ?? "default";
    if (prov === "default") return null;
    const label = formatControlLabel(field);
    const resetTargetLayer: ControlLayerScope = prov === "scene" ? "scene" : "collection";

    return (
      <span className="studio-prov-actions" data-control-provenance={prov}>
        <Badge variant={prov === "scene" ? "blue" : "outline"} className="studio-provenance-pill">
          {formatProvenanceLayer(prov, tr)}
        </Badge>
        {prov === "scene" && field.kind !== "image" ? (
          <button
            type="button"
            onClick={() => onPromoteToCollection(field.key)}
            aria-label={tr("studio.shareControl", "Set {field} as a collection default", { field: label })}
            title={tr("studio.useAsCollectionDefault", "Set as collection default")}
            className="studio-icon-btn studio-icon-btn--tiny"
          >
            <Layers className="h-3 w-3" />
          </button>
        ) : null}
        {(prov === "scene" || prov === "collection") ? (
          <button
            type="button"
            onClick={() => onResetOverride(field.key, resetTargetLayer)}
            aria-label={tr("studio.resetControl", "Reset {field}", { field: label, })}
            title={
              prov === "scene"
                ? tr("studio.restoreInherited", "Restore inherited value")
                : tr("studio.restoreWorkflowDefault", "Restore workflow default")
            }
            className="studio-icon-btn studio-icon-btn--tiny"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        ) : null}
      </span>
    );
  };

  return (
    <aside aria-label={tr("studio.workflowInspector", "Workflow inspector")} className="studio-inspector">
      <div className="studio-inspector__top">
        <div className="studio-inspector__heading">
          <span>{tr("studio.workflowInspector", "Workflow inspector")}</span>
          {currentWfSummary ? (
            <Badge variant="outline" className="font-mono">{currentWfSummary.controlCount}c</Badge>
          ) : null}
        </div>
        {workflows.length > 0 ? (
          <Select value={workflowName} onValueChange={onSelectWorkflow}>
            <SelectTrigger aria-label={tr("studio.workflowDefault", "Workflow")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {workflows.map((wf) => (
                <SelectItem key={wf.name} value={wf.name}>{wf.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
      <div className="studio-inspector__body">
        {grouped.length === 0 ? (
          <div className="studio-empty-hint py-6 text-center">
            {tr("studio.noWorkflowControls", "This workflow has no exposed controls")}
          </div>
        ) : (
          grouped.map(({ group, fields }) => {
            const meta = GROUP_META[group];
            return (
              <Disclosure
                key={group}
                defaultOpen={group === "sampling" || group === "models"}
                title={tr(meta.key, meta.en)}
                badge={<span className="font-mono text-[10px]">{fields.length}</span>}
              >
                <div className="studio-inspector__group">
                  {group === "sampling" ? (
                    <div className="studio-seed-box">
                      <div className="studio-seed-box__toggle">
                        <span>{tr("studio.randomSeed", "Randomize seed each run")}</span>
                        <Switch
                          checked={randomSeed}
                          onCheckedChange={onChangeRandomSeed}
                          aria-label={tr("studio.randomSeed", "Randomize seed each run")}
                        />
                      </div>
                      {!randomSeed ? (
                        <div className="studio-seed-box__pin">
                          <Pin className="h-3 w-3 text-[var(--geist-blue)]" />
                          <Input
                            type="number"
                            value={pinnedSeed !== null ? String(pinnedSeed) : ""}
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              if (!raw) {
                                onChangePinnedSeed(null);
                                return;
                              }
                              const num = Number(raw);
                              if (Number.isFinite(num)) onChangePinnedSeed(Math.trunc(num));
                            }}
                            placeholder="Pinned seed…"
                            aria-label="Pinned seed"
                            className="h-7 font-mono text-xs"
                          />
                        </div>
                      ) : null}
                      <Button size="sm" variant="ghost" onClick={onSaveSamplingDefaults}>
                        {tr("studio.applySamplingDefaults", "Set sampling and canvas as collection defaults")}
                      </Button>
                    </div>
                  ) : null}
                  {fields.map((field) => {
                    const effectiveValue = resolveControlEffectiveValue(
                      field,
                      effectiveControls,
                      collection,
                      scene,
                    );
                    const label = formatControlLabel(field);
                    const provNode = renderProvenanceControl(field);
                    if (field.kind === "bool" || field.kind === "boolean") {
                      return (
                        <div key={field.key} data-control-key={field.key} className="studio-control-bool">
                          <div className="studio-control-row__head">
                            <span className="studio-control-label" title={field.key}>{label}</span>
                            {provNode}
                          </div>
                          <Switch
                            checked={Boolean(effectiveValue)}
                            aria-label={label}
                            onCheckedChange={(checked) => onPatchControl(field.key, checked)}
                          />
                        </div>
                      );
                    }
                    if (field.kind === "image") {
                      const sha =
                        inputAssets[field.key] ??
                        (field.bindingKey ? inputAssets[field.bindingKey] : undefined);
                      return (
                        <WorkflowImageInputCard
                          key={field.key}
                          field={field}
                          value={String(effectiveValue ?? "")}
                          assetSha256={sha}
                          provenanceBadge={provNode}
                          onChange={(filename, nextSha) => onPatchImage(field.key, filename, nextSha) }
                          onNotify={onNotify}
                        />
                      );
                    }
                    if (field.kind === "enum" || field.kind === "combo") {
                      const currentStr = String(effectiveValue ?? "");
                      const choices = resolveEnumChoices(field, currentStr, checkpointChoices, loraChoices);
                      if (choices.length > 0) {
                        const isModelField =
                          field.group === "models" ||
                          field.bindingKey === "checkpoint" ||
                          Boolean(field.bindingKey?.toLowerCase().includes("lora"));
                        return (
                          <div key={field.key} data-control-key={field.key} className="studio-control-field">
                            <div className="studio-control-row__head">
                              <span className="studio-control-label" title={field.key}>{label}</span>
                              {provNode}
                            </div>
                            <Select
                              value={currentStr || choices[0] || ""}
                              onValueChange={(nextVal) => onPatchControl(field.key, nextVal)}
                            >
                              <SelectTrigger aria-label={label}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {choices.map((opt) => (
                                  <SelectItem key={opt} value={opt}>
                                    {isModelField ? shortModelLabel(opt) || opt : opt}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        );
                      }
                    }
                    if (field.kind === "int" || field.kind === "float") {
                      const numVal = Number(effectiveValue ?? field.default ?? 0);
                      const safeNum = Number.isFinite(numVal) ? numVal : 0;
                      const step = field.step ?? (field.kind === "int" ? 1 : 0.05);
                      const hasBoundedRange =
                        field.min !== undefined &&
                        field.max !== undefined &&
                        field.max > field.min &&
                        field.max - field.min <= 4096;

                      return (
                        <div key={field.key} data-control-key={field.key} className="studio-control-field">
                          <div className="studio-control-row__head">
                            <span className="studio-control-label" title={field.key}>{label}</span>
                            {provNode}
                          </div>
                          <div className="studio-control-numeric">
                            {hasBoundedRange ? (
                              <Slider
                                value={safeNum}
                                min={field.min ?? 0}
                                max={field.max ?? 100}
                                step={step}
                                aria-label={`${label} slider`}
                                onValueChange={(next) =>
                                  onPatchControl(field.key, field.kind === "int" ? Math.round(next) : next)
                                }
                              />
                            ) : null}
                            <Input
                              type="number"
                              min={field.min}
                              max={field.max}
                              step={step}
                              value={String(safeNum)}
                              aria-label={label}
                              onChange={(e) => {
                                const parsed = Number(e.target.value);
                                if (Number.isFinite(parsed)) {
                                  onPatchControl(field.key, field.kind === "int" ? Math.trunc(parsed) : parsed);
                                }
                              }}
                              className="h-7 w-24 shrink-0 font-mono text-xs"
                            />
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div key={field.key} data-control-key={field.key} className="studio-control-field">
                        <div className="studio-control-row__head">
                          <span className="studio-control-label" title={field.key}>{label}</span>
                          {provNode}
                        </div>
                        <Input
                          value={String(effectiveValue ?? "")}
                          aria-label={label}
                          onChange={(e) => onPatchControl(field.key, e.target.value)}
                          className="h-7 text-xs"
                        />
                      </div>
                    );
                  })}
                </div>
              </Disclosure>
            );
          })
        )}
      </div>
    </aside>
  );
}
