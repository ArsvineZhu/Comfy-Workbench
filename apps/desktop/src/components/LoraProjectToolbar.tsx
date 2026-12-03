import { FileSliders } from "lucide-react";
import type { LoraBaseModelOption, LoraProject } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
        <div className="flex items-center gap-2">
          <FileSliders className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <CardTitle>训练参数配置</CardTitle>
        </div>
      </CardHeader>

      <CardContent className="pt-3 space-y-3 text-xs">
        <div className="space-y-1">
          <label className="block text-[11px] text-[var(--fg-secondary)]">底模权重</label>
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

        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--fg-secondary)]">预测类型</label>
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

          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--fg-secondary)]">训练结构</label>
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
        </div>

        <div className="flex items-end justify-between gap-2 pt-0.5">
          <div className="space-y-1">
            <label className="block text-[11px] text-[var(--fg-secondary)]" htmlFor="lora-target-steps">
              目标总步数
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
            生成训练配置
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
