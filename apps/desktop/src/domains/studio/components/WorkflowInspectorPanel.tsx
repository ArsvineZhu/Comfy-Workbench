import { useMemo, useState } from "react";
import { Layers, Pin, RotateCcw } from "lucide-react";
import type {
  ControlField,
  PromptCollection,
  PromptScene,
  WorkflowSummary,
} from "@comfy-workbench/protocol";
import type { MessageKey } from "../../../infra/i18n";
import {
  Badge,
  Button,
  Disclosure,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Slider,
  Switch,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../ui";
import { formatProvenanceLayer, shortModelLabel, useStudioText } from "../model/studioText";
import {
  formatControlLabel,
  formatControlTooltip,
  groupWorkflowControls,
  isControlDisabledByToggle,
  resolveControlEffectiveValue,
  type ControlGroupKey,
  type ControlLayerScope,
} from "../model/workflowBindings";
import { WorkflowImageInputCard } from "./WorkflowImageInputCard";

const GROUP_TITLE_KEYS: Readonly<Record<ControlGroupKey, MessageKey>> = {
  sampling: "studio.samplingAndSize",
  models: "studio.modelsAndLora",
  references: "studio.referencePose",
  postprocess: "studio.upscaleAndRefine",
  other: "studio.otherControls",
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
  const { locale, t } = useStudioText();
  const [showAdvanced, setShowAdvanced] = useState(false);
  const advancedCount = useMemo(() => controls.filter((c) => c.advanced).length, [controls]);
  const visibleControls = useMemo(
    () => (showAdvanced ? controls : controls.filter((c) => !c.advanced)),
    [controls, showAdvanced],
  );
  const grouped = groupWorkflowControls(visibleControls);
  const currentWfSummary = workflows.find((w) => w.name === workflowName);

  const renderControlLabel = (field: ControlField, label: string) => (
    <Tooltip delayDuration={250}>
      <TooltipTrigger asChild>
        <span className="studio-control-label studio-control-label--tip">{label}</span>
      </TooltipTrigger>
      <TooltipContent side="left" className="whitespace-pre-line font-mono text-[11px]">
        {formatControlTooltip(field, locale)}
      </TooltipContent>
    </Tooltip>
  );

  const renderProvenanceControl = (field: ControlField) => {
    const prov = controlProvenance[field.key] ?? "default";
    if (prov === "default") return null;
    const label = formatControlLabel(field, locale);
    const resetTargetLayer: ControlLayerScope = prov === "scene" ? "scene" : "collection";

    return (
      <span className="studio-prov-actions" data-control-provenance={prov}>
        <Badge variant={prov === "scene" ? "blue" : "outline"} className="studio-provenance-pill">
          {formatProvenanceLayer(prov, t)}
        </Badge>
        {prov === "scene" && field.kind !== "image" ? (
          <button
            type="button"
            onClick={() => onPromoteToCollection(field.key)}
            aria-label={t("studio.shareControl", { field: label })}
            title={t("studio.useAsCollectionDefault")}
            className="studio-icon-btn studio-icon-btn--tiny"
          >
            <Layers className="h-3 w-3" />
          </button>
        ) : null}
        {prov === "scene" || prov === "collection" ? (
          <button
            type="button"
            onClick={() => onResetOverride(field.key, resetTargetLayer)}
            aria-label={t("studio.resetControl", { field: label })}
            title={
              prov === "scene" ? t("studio.restoreInherited") : t("studio.restoreWorkflowDefault")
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
    <aside aria-label={t("studio.workflowInspector")} className="studio-inspector">
      <div className="studio-inspector__top">
        <div className="studio-inspector__heading">
          <span>{t("studio.workflowInspector")}</span>
          <div className="flex items-center gap-2">
            {currentWfSummary ? (
              <Badge variant="outline" className="font-mono">
                {advancedCount > 0 && !showAdvanced
                  ? `${visibleControls.length}/${controls.length}`
                  : visibleControls.length}
              </Badge>
            ) : null}
          </div>
        </div>
        {workflows.length > 0 ? (
          <Select value={workflowName} onValueChange={onSelectWorkflow}>
            <SelectTrigger aria-label={t("studio.workflowDefault")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {workflows.map((wf) => (
                <SelectItem key={wf.name} value={wf.name}>
                  {wf.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {advancedCount > 0 ? (
          <div
            className="studio-inspector__advanced-row"
            data-testid="toggle-advanced-controls-row"
          >
            <span>{t("studio.advanced")}</span>
            <Switch
              checked={showAdvanced}
              aria-label={t("studio.advanced")}
              onCheckedChange={setShowAdvanced}
            />
          </div>
        ) : null}
      </div>
      <div className="studio-inspector__body">
        {grouped.length === 0 ? (
          <div className="studio-empty-hint py-6 text-center">{t("studio.noWorkflowControls")}</div>
        ) : (
          grouped.map(({ group, fields }) => (
            <Disclosure
              key={group}
              defaultOpen={group === "sampling" || group === "models"}
              title={t(GROUP_TITLE_KEYS[group])}
              badge={<span className="font-mono text-[10px]">{fields.length}</span>}
            >
              <div className="studio-inspector__group">
                {group === "sampling" ? (
                  <div className="studio-seed-box">
                    <div className="studio-seed-box__toggle">
                      <span>{t("studio.randomSeed")}</span>
                      <Switch
                        checked={randomSeed}
                        onCheckedChange={onChangeRandomSeed}
                        aria-label={t("studio.randomSeed")}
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
                          placeholder={t("studio.pinnedSeedPlaceholder")}
                          aria-label={t("studio.pinnedSeed")}
                          className="h-7 font-mono text-xs"
                        />
                      </div>
                    ) : null}
                    <Button size="sm" variant="ghost" onClick={onSaveSamplingDefaults}>
                      {t("studio.applySamplingDefaults")}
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
                  const label = formatControlLabel(field, locale);
                  const provNode = renderProvenanceControl(field);
                  if (field.kind === "bool" || field.kind === "boolean") {
                    return (
                      <div
                        key={field.key}
                        data-control-key={field.key}
                        className="studio-control-bool"
                      >
                        <div className="studio-control-row__head">
                          {renderControlLabel(field, label)}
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
                        disabledHint={isControlDisabledByToggle(
                          field,
                          controls,
                          effectiveControls,
                          collection,
                          scene,
                        )}
                        onChange={(filename, nextSha) => onPatchImage(field.key, filename, nextSha)}
                        onNotify={onNotify}
                      />
                    );
                  }
                  if (field.kind === "enum" || field.kind === "combo") {
                    const currentStr = String(effectiveValue ?? "");
                    const choices = resolveEnumChoices(
                      field,
                      currentStr,
                      checkpointChoices,
                      loraChoices,
                    );
                    if (choices.length > 0) {
                      const isModelField =
                        field.group === "models" ||
                        field.bindingKey === "checkpoint" ||
                        Boolean(field.bindingKey?.toLowerCase().includes("lora"));
                      return (
                        <div
                          key={field.key}
                          data-control-key={field.key}
                          className="studio-control-field"
                        >
                          <div className="studio-control-row__head">
                            {renderControlLabel(field, label)}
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
                      <div
                        key={field.key}
                        data-control-key={field.key}
                        className="studio-control-field"
                      >
                        <div className="studio-control-row__head">
                          {renderControlLabel(field, label)}
                          {provNode}
                        </div>
                        <div className="studio-control-numeric">
                          {hasBoundedRange ? (
                            <Slider
                              value={safeNum}
                              min={field.min ?? 0}
                              max={field.max ?? 100}
                              step={step}
                              aria-label={t("studio.sliderAria", { field: label })}
                              onValueChange={(next) =>
                                onPatchControl(
                                  field.key,
                                  field.kind === "int" ? Math.round(next) : next,
                                )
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
                                onPatchControl(
                                  field.key,
                                  field.kind === "int" ? Math.trunc(parsed) : parsed,
                                );
                              }
                            }}
                            className={
                              hasBoundedRange
                                ? "h-7 w-[4.75rem] shrink-0 font-mono text-xs tabular-nums"
                                : "h-7 min-w-0 flex-1 font-mono text-xs tabular-nums studio-numeric-no-spin"
                            }
                          />
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={field.key}
                      data-control-key={field.key}
                      className="studio-control-field"
                    >
                      <div className="studio-control-row__head">
                        {renderControlLabel(field, label)}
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
          ))
        )}
      </div>
    </aside>
  );
}
