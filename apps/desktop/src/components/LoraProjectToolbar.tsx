import { type ReactNode, useState } from "react";
import { FileSliders, Share2 } from "lucide-react";
import type { LoraBaseModelEntry, LoraPreset, LoraProjectSummary, PredictionType } from "@/api/lora";
import { ShareWithAgentDialog } from "@/components/ShareWithAgentDialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n";

interface LoraProjectToolbarProps {
  project: LoraProjectSummary;
  baseModels: LoraBaseModelEntry[];
  preset: LoraPreset;
  targetSteps: number;
  busyAction: string | null;
  onPresetChange: (preset: LoraPreset) => void;
  onTargetStepsChange: (steps: number) => void;
  onPlan: () => void;
  onPatchConfig: (patch: { baseModel?: string; predictionType?: PredictionType }) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
  footer?: ReactNode;
}

export function LoraProjectToolbar({
  project,
  baseModels,
  preset,
  targetSteps,
  busyAction,
  onPresetChange,
  onTargetStepsChange,
  onPlan,
  onPatchConfig,
  onNotify,
  footer,
}: LoraProjectToolbarProps) {
  const { t } = useI18n();
  const [shareOpen, setShareOpen] = useState(false);
  const busy = busyAction !== null;
  const modelOptions = baseModels.some((m) => m.filename === project.baseModel)
    ? baseModels
    : [
        {
          id: project.baseModel,
          filename: project.baseModel,
          group: "custom",
          predictionType: project.predictionType ?? "eps",
          sizeHint: "",
          url: "",
        },
        ...baseModels,
      ];

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FileSliders className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
            <CardTitle>{t("lora.config.title")}</CardTitle>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setShareOpen(true)}>
            <Share2 className="h-3.5 w-3.5" />
            {t("agent.shareButton")}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="pt-3 space-y-3 text-xs">
        <div className="space-y-1">
          <label className="block text-[11px] text-[var(--fg-secondary)]">{t("lora.config.baseModel")}</label>
          <Select value={project.baseModel} disabled={busy} onValueChange={(v) => onPatchConfig({ baseModel: v })}>
            <SelectTrigger>
              <SelectValue placeholder={t("lora.config.pickBaseModel")} />
            </SelectTrigger>
            <SelectContent>
              {modelOptions.map((m) => (
                <SelectItem key={m.filename} value={m.filename}>
                  {m.filename}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--fg-secondary)]">{t("lora.config.predType")}</label>
            <Select
              value={project.predictionType}
              disabled={busy}
              onValueChange={(v) => onPatchConfig({ predictionType: v as PredictionType })}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="eps">EPS</SelectItem>
                <SelectItem value="vpred">v-pred</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--fg-secondary)]">{t("lora.config.structure")}</label>
            <Select value={preset} disabled={busy} onValueChange={(v) => onPresetChange(v as "lora" | "locon")}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="locon">LoCon</SelectItem>
                <SelectItem value="lora">LoRA</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="flex items-end justify-between gap-2 pt-0.5">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--fg-secondary)]" htmlFor="lora-target-steps">
              {t("lora.config.targetSteps")}
            </label>
            <Input
              id="lora-target-steps"
              type="number"
              min={100}
              step={100}
              value={targetSteps}
              onChange={(e) => onTargetStepsChange(Number(e.target.value) || 1600)}
              className="w-28 tabular-mono"
            />
          </div>

          <Button size="sm" variant="primary" disabled={busy} onClick={onPlan}>
            <FileSliders className="h-3.5 w-3.5" />
            {t("lora.config.generatePlan")}
          </Button>
        </div>
      </CardContent>

      {footer}

      <ShareWithAgentDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        resourceKind="loraProject"
        resourceId={project.name}
        resourceLabel={project.name}
        onNotify={(msg, tone, detail) => onNotify?.(msg, tone, detail)}
      />
    </Card>
  );
}
