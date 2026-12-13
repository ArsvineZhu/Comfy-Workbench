import { useState } from "react";
import type { DetailedControlField as WorkflowControlField } from "@comfy-workbench/protocol";
import { Layers, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { ControlValue } from "@/lib/runOutputs";
import { cn } from "@/lib/utils";
import { isControlDisabled } from "@/studio/lib/workflowControls";
import type { ControlProvenance } from "@/studio/lib/workflowState";
import { WorkflowImageInputCard } from "./WorkflowImageInputCard";
import { type MessageKey, useI18n } from "@/i18n";

interface WorkflowInspectorProps {
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  provenanceByKey?: Record<string, ControlProvenance>;
  inputAssets?: Record<string, string>;
  activeInstanceUrl?: string;
  randomSeed: boolean;
  onChangeRandomSeed: (value: boolean) => void;
  onApplyParamsToCollectionDefaults: () => void;
  onPatchValues: (patch: Record<string, ControlValue>) => void;
  onPatchImage: (key: string, val: string, sha256?: string | null) => void;
  onResetOverride?: (key: string, layer: "scene" | "collection") => void;
  onPromoteToCollection?: (key: string) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

const GROUP_TITLES: Readonly<Partial<Record<string, MessageKey>>> = {
  sampling: "studio.samplingAndSize",
  models: "studio.modelsAndLora",
  references: "studio.referencePose",
  postprocess: "studio.upscaleAndRefine",
  other: "studio.otherControls",
};

const GROUP_ORDER = ["sampling", "models", "references", "postprocess", "other"];

export function WorkflowInspector({
  controls,
  values,
  provenanceByKey,
  inputAssets,
  activeInstanceUrl,
  randomSeed,
  onChangeRandomSeed,
  onApplyParamsToCollectionDefaults,
  onPatchValues,
  onPatchImage,
  onResetOverride,
  onPromoteToCollection,
  onNotify,
}: WorkflowInspectorProps) {
  const { t } = useI18n();
  const [showAdvanced, setShowAdvanced] = useState(false);

  const visible = controls.filter((c) => showAdvanced || !c.advanced);
  const grouped = new Map<string, WorkflowControlField[]>();
  for (const field of visible) {
    const bucket = grouped.get(field.group);
    if (bucket) {
      bucket.push(field);
    } else {
      grouped.set(field.group, [field]);
    }
  }

  const orderedGroups = [...grouped.keys()].sort((a, b) => {
    const ia = GROUP_ORDER.indexOf(a);
    const ib = GROUP_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });

  const renderProvenanceActions = (field: WorkflowControlField) => {
    const provenance = provenanceByKey?.[field.key] ?? "default";
    if (provenance === "default") {
      return null;
    }
    return (
      <span className="inline-flex shrink-0 items-center gap-1">
        <span
          className={cn(
            "rounded px-1 py-0.5 text-[11px] font-medium leading-none",
            provenance === "scene"
              ? "bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
              : "bg-[var(--bg-elevated)] text-[var(--fg-muted)]",
          )}
        >
          {provenance === "scene" ? t("studio.sceneScope") : t("studio.collectionScope")}
        </span>
        {provenance === "scene" && field.kind !== "image" && onPromoteToCollection ? (
          <button
            type="button"
            title={t("studio.useAsCollectionDefault")}
            aria-label={t("studio.shareControl", { field: field.label })}
            onClick={() => onPromoteToCollection(field.key)}
            className="rounded p-0.5 text-[var(--fg-muted)] hover:text-[var(--geist-blue)] cursor-pointer"
          >
            <Layers className="h-2.5 w-2.5" />
          </button>
        ) : null}
        {onResetOverride ? (
          <button
            type="button"
            title={provenance === "scene" ? t("studio.restoreInherited") : t("studio.restoreWorkflowDefault")}
            aria-label={t("studio.resetControl", { field: field.label })}
            onClick={() => onResetOverride(field.key, provenance)}
            className="rounded p-0.5 text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
          >
            <RotateCcw className="h-2.5 w-2.5" />
          </button>
        ) : null}
      </span>
    );
  };

  return (
    <div className="flex h-full flex-col border-l border-[var(--border-hairline)] bg-[var(--bg-sidebar)] backdrop-blur-md">
      <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-3.5 py-2.5 shrink-0">
        <span className="text-xs font-semibold text-[var(--fg-primary)]">{t("studio.workflowInspector")}</span>
        <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--fg-secondary)] cursor-pointer">
          <span>{t("studio.advanced")}</span>
          <Switch checked={showAdvanced} onCheckedChange={setShowAdvanced} />
        </label>
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 py-2 space-y-1">
        {orderedGroups.length === 0 ? (
          <div className="py-6 text-center text-xs text-[var(--fg-muted)]">{t("studio.noWorkflowControls")}</div>
        ) : (
          orderedGroups.map((group) => {
            const fields = grouped.get(group) ?? [];
            return (
              <Disclosure
                key={group}
                defaultOpen={group === "sampling" || group === "models"}
                title={GROUP_TITLES[group] ? t(GROUP_TITLES[group]) : group}
              >
                <div className="space-y-2.5">
                  {group === "sampling" ? (
                    <div className="space-y-2 border-b border-[var(--border-hairline)] pb-2">
                      <label className="flex items-center justify-between text-xs text-[var(--fg-secondary)]">
                        <span>{t("studio.randomSeed")}</span>
                        <Switch checked={randomSeed} onCheckedChange={onChangeRandomSeed} />
                      </label>
                      <Button size="sm" variant="ghost" onClick={onApplyParamsToCollectionDefaults}>
                        {t("studio.applySamplingDefaults")}
                      </Button>
                    </div>
                  ) : null}
                  {fields.map((field) => {
                    const current = values[field.key] ?? field.value;
                    const provenanceActions = renderProvenanceActions(field);

                    if (field.kind === "boolean") {
                      return (
                        <div key={field.key} className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[var(--fg-secondary)]" title={field.key}>
                              {field.label}
                            </span>
                            {provenanceActions}
                          </div>
                          <Switch
                            checked={Boolean(current)}
                            onCheckedChange={(checked) => onPatchValues({ [field.key]: checked })}
                          />
                        </div>
                      );
                    }
                    if (field.kind === "combo" && field.options && field.options.length > 0) {
                      return (
                        <div key={field.key} className="space-y-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <label className="block truncate text-[11px] text-[var(--fg-secondary)]" title={field.key}>
                              {field.label}
                            </label>
                            {provenanceActions}
                          </div>
                          <Select
                            value={String(current)}
                            onValueChange={(val) => onPatchValues({ [field.key]: val })}
                          >
                            <SelectTrigger className="h-7 text-[11px]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {field.options.map((opt) => (
                                <SelectItem key={opt} value={opt}>
                                  {opt}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      );
                    }
                    if (field.kind === "image") {
                      return (
                        <WorkflowImageInputCard
                          key={field.key}
                          field={field}
                          value={String(current)}
                          assetSha256={inputAssets?.[field.key]}
                          activeInstanceUrl={activeInstanceUrl}
                          headerExtra={provenanceActions}
                          disabledHint={isControlDisabled(field, controls, values)}
                          onChange={(val, sha) => onPatchImage(field.key, val, sha)}
                          onNotify={onNotify}
                        />
                      );
                    }
                    if (field.kind === "int" || field.kind === "float") {
                      return (
                        <div key={field.key} className="space-y-1">
                          <div className="flex items-center justify-between gap-1.5">
                            <label className="block truncate text-[11px] text-[var(--fg-secondary)]" title={field.key}>
                              {field.label}
                            </label>
                            {provenanceActions}
                          </div>
                          <Input
                            type="number"
                            min={field.min}
                            max={field.max}
                            step={field.step ?? (field.kind === "int" ? 1 : 0.05)}
                            value={String(current)}
                            onChange={(e) => {
                              const num = Number(e.target.value);
                              if (Number.isFinite(num)) {
                                onPatchValues({ [field.key]: num });
                              }
                            }}
                            className="h-7 tabular-mono text-xs"
                          />
                        </div>
                      );
                    }
                    return (
                      <div key={field.key} className="space-y-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <label className="block truncate text-[11px] text-[var(--fg-secondary)]" title={field.key}>
                            {field.label}
                          </label>
                          {provenanceActions}
                        </div>
                        <Input
                          value={String(current)}
                          onChange={(e) => onPatchValues({ [field.key]: e.target.value })}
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
    </div>
  );
}
