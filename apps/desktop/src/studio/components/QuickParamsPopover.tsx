import { Layers, Sliders } from "lucide-react";
import type { ControlValue } from "@/api/history";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { findWorkflowControl } from "@/studio/lib/workflowControls";

interface QuickParamsPopoverProps {
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  randomSeed: boolean;
  onChangeRandomSeed: (val: boolean) => void;
  onPatchValues: (patch: Record<string, ControlValue>) => void;
  onApplyToCollectionDefaults?: () => void;
}

const RES_PRESETS: Array<[number, number, string]> = [
  [832, 1216, "竖版 832×1216"],
  [1024, 1024, "方图 1024×1024"],
  [1216, 832, "横版 1216×832"],
  [768, 1344, "长屏 768×1344"],
];

export function QuickParamsPopover({
  controls,
  values,
  randomSeed,
  onChangeRandomSeed,
  onPatchValues,
  onApplyToCollectionDefaults,
}: QuickParamsPopoverProps) {
  const widthCtrl = findWorkflowControl(controls, "width");
  const heightCtrl = findWorkflowControl(controls, "height");
  const stepsCtrl = findWorkflowControl(controls, "steps");
  const cfgCtrl = findWorkflowControl(controls, "cfg");
  const seedCtrl = findWorkflowControl(controls, "seed");
  const denoiseCtrl = findWorkflowControl(controls, "denoise");

  const patchNumeric = (key: string, raw: string) => {
    const num = Number(raw);
    if (Number.isFinite(num)) {
      onPatchValues({ [key]: num });
    }
  };

  const widthVal = widthCtrl ? Number(values[widthCtrl.key] ?? widthCtrl.value ?? 832) : null;
  const heightVal = heightCtrl ? Number(values[heightCtrl.key] ?? heightCtrl.value ?? 1216) : null;
  const stepsVal = stepsCtrl ? Number(values[stepsCtrl.key] ?? stepsCtrl.value ?? 24) : null;
  const cfgVal = cfgCtrl ? Number(values[cfgCtrl.key] ?? cfgCtrl.value ?? 5.5) : null;

  const badgeText = [
    widthVal && heightVal ? `${widthVal}×${heightVal}` : null,
    stepsVal ? `${stepsVal}步` : null,
    cfgVal !== null ? `CFG ${cfgVal}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={badgeText || "快捷参数"}
          className="inline-flex h-7 shrink-0 max-w-[200px] items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium tabular-mono text-[var(--fg-primary)] hover:border-[var(--border-strong)] cursor-pointer"
        >
          <Sliders className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
          <span className="truncate">{badgeText || "快捷参数"}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3.5 space-y-3">
        <div className="text-xs font-semibold text-[var(--fg-primary)]">常用采样与画幅参数</div>

        {widthCtrl && heightCtrl ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap gap-1">
              {RES_PRESETS.map(([w, h, label]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => onPatchValues({ [widthCtrl.key]: w, [heightCtrl.key]: h })}
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] tabular-mono text-[var(--fg-secondary)] hover:border-[var(--border-strong)] cursor-pointer"
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11px] text-[var(--fg-secondary)]">宽度</label>
                <Input
                  type="number"
                  step={64}
                  value={String(widthVal ?? "")}
                  onChange={(e) => patchNumeric(widthCtrl.key, e.target.value)}
                  className="tabular-mono"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] text-[var(--fg-secondary)]">高度</label>
                <Input
                  type="number"
                  step={64}
                  value={String(heightVal ?? "")}
                  onChange={(e) => patchNumeric(heightCtrl.key, e.target.value)}
                  className="tabular-mono"
                />
              </div>
            </div>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2">
          {stepsCtrl ? (
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">步数 Steps</label>
              <Input
                type="number"
                step={1}
                value={String(stepsVal ?? "")}
                onChange={(e) => patchNumeric(stepsCtrl.key, e.target.value)}
                className="tabular-mono"
              />
            </div>
          ) : null}
          {cfgCtrl ? (
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">CFG 引导</label>
              <Input
                type="number"
                step={0.5}
                value={String(cfgVal ?? "")}
                onChange={(e) => patchNumeric(cfgCtrl.key, e.target.value)}
                className="tabular-mono"
              />
            </div>
          ) : null}
        </div>

        {denoiseCtrl ? (
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">降噪强度 Denoise</label>
            <Input
              type="number"
              step={0.05}
              min={0}
              max={1}
              value={String(values[denoiseCtrl.key] ?? denoiseCtrl.value ?? 1)}
              onChange={(e) => patchNumeric(denoiseCtrl.key, e.target.value)}
              className="tabular-mono"
            />
          </div>
        ) : null}

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] pt-2">
          <span className="text-xs text-[var(--fg-secondary)]">每次运行随机种子</span>
          <Switch checked={randomSeed} onCheckedChange={onChangeRandomSeed} />
        </div>

        {!randomSeed && seedCtrl ? (
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">固定 Seed</label>
            <Input
              type="number"
              value={String(values[seedCtrl.key] ?? seedCtrl.value ?? 0)}
              onChange={(e) => patchNumeric(seedCtrl.key, e.target.value)}
              className="tabular-mono"
            />
          </div>
        ) : null}

        {onApplyToCollectionDefaults ? (
          <div className="flex justify-end border-t border-[var(--border-hairline)] pt-2">
            <button
              type="button"
              onClick={onApplyToCollectionDefaults}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--geist-blue)] hover:underline cursor-pointer"
            >
              <Layers className="h-3 w-3" />
              将当前参数应用到合集默认
            </button>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
