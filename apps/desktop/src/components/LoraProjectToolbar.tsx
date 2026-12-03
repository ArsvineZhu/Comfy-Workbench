import { ClipboardCheck, FileSliders, Layers, Loader2, Sparkles } from "lucide-react";
import type { LoraBaseModelOption, LoraProject } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface LoraProjectToolbarProps {
  project: LoraProject;
  baseModels: LoraBaseModelOption[];
  preset: "lora" | "locon";
  targetSteps: number;
  busyAction: string | null;
  onPresetChange: (preset: "lora" | "locon") => void;
  onTargetStepsChange: (steps: number) => void;
  onTag: () => void;
  onAudit: () => void;
  onPrepare: () => void;
  onPlan: () => void;
  onPatchConfig: (patch: { baseModel?: string; predictionType?: "eps" | "v_prediction" }) => void;
}

export function LoraProjectToolbar({
  project,
  baseModels,
  preset,
  targetSteps,
  busyAction,
  onPresetChange,
  onTargetStepsChange,
  onTag,
  onAudit,
  onPrepare,
  onPlan,
  onPatchConfig,
}: LoraProjectToolbarProps) {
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
      <CardContent className="pt-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={onTag}>
              {busyAction === "tag" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              增量打标
            </Button>

            <Button size="sm" variant="secondary" disabled={busy} onClick={onAudit}>
              <ClipboardCheck className="h-3.5 w-3.5" />
              生成审计
            </Button>

            <Button size="sm" variant="secondary" disabled={busy} onClick={onPrepare}>
              <Layers className="h-3.5 w-3.5" />
              准备训练集
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <div className="w-44">
              <Select value={project.baseModel} disabled={busy} onValueChange={(v) => onPatchConfig({ baseModel: v })}>
                <SelectTrigger>
                  <SelectValue placeholder="选择底模" />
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
            <div className="w-28">
              <Select
                value={project.predictionType ?? "eps"}
                disabled={busy}
                onValueChange={(v) => onPatchConfig({ predictionType: v as "eps" | "v_prediction" })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="eps">EPS</SelectItem>
                  <SelectItem value="v_prediction">v-pred</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="w-24">
              <Select value={preset} onValueChange={(v) => onPresetChange(v as "lora" | "locon")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="locon">LoCon</SelectItem>
                  <SelectItem value="lora">LoRA</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Input
              type="number"
              min={100}
              step={100}
              value={targetSteps}
              onChange={(e) => onTargetStepsChange(Number(e.target.value) || 1600)}
              className="w-24 tabular-mono"
              aria-label="目标步数"
            />
            <Button size="sm" variant="primary" disabled={busy} onClick={onPlan}>
              <FileSliders className="h-3.5 w-3.5" />
              生成配置
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
