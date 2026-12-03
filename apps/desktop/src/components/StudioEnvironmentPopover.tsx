import { useState } from "react";
import { Download, FolderOpen, HardDrive, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { JobSummary, ModelStatus, SystemInfo, VisionComputeMode } from "@/api/types";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { InfoTip } from "@/components/ui/tooltip";
import { cn, formatBytes } from "@/lib/utils";

interface StudioEnvironmentPopoverProps {
  online: boolean;
  systemInfo: SystemInfo | null;
  models: ModelStatus[];
  jobs: JobSummary[];
  downloadingModelId: string | null;
  onOpenDataDir: () => void;
  onChangeVisionCompute: (mode: VisionComputeMode) => void;
  onDownloadModel: (id: string) => void;
  onRefresh: () => void;
}

const VISION_MODES: Array<{ value: VisionComputeMode; label: string }> = [
  { value: "auto", label: "优先云端" },
  { value: "cloud", label: "仅云端" },
  { value: "local", label: "仅本机" },
];

export function StudioEnvironmentPopover({
  online,
  systemInfo,
  models,
  jobs,
  downloadingModelId,
  onOpenDataDir,
  onChangeVisionCompute,
  onDownloadModel,
  onRefresh,
}: StudioEnvironmentPopoverProps) {
  const [open, setOpen] = useState(false);
  const missingModels = models.filter((m) => !m.installed).length;
  const currentMode = systemInfo?.settings.visionCompute ?? "auto";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors cursor-pointer",
            open
              ? "bg-[var(--bg-elevated)] text-[var(--fg-primary)]"
              : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--fg-primary)]",
          )}
        >
          <span className="flex items-center gap-2 min-w-0">
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-medium">环境与模型</span>
          </span>
          {missingModels > 0 ? (
            <Badge variant="amber">{missingModels}</Badge>
          ) : (
            <span
              aria-hidden="true"
              className={cn(
                "h-2 w-2 shrink-0 rounded-full",
                online ? "bg-[var(--geist-green)]" : "bg-[var(--geist-amber)]",
              )}
            />
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent side="right" align="end" sideOffset={8} className="w-[360px] space-y-4 p-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <HardDrive className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
            <span className="text-xs font-semibold">运行环境与便携存储</span>
          </div>
          <div className="flex items-center gap-1">
            <Badge variant={online ? "green" : "red"}>{online ? "在线" : "离线"}</Badge>
            <Button size="icon-sm" variant="ghost" onClick={onRefresh} aria-label="刷新环境状态">
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--fg-secondary)]">便携数据目录</span>
            <InfoTip text="模型、SQLite 数据库、素材缓存与 LoRA 工程均存放在此目录，不写入系统盘。" />
          </div>
          <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
            <code className="flex-1 truncate tabular-mono text-[11px] text-[var(--fg-secondary)]">
              {systemInfo?.dataDir ?? "./studio_data"}
            </code>
            <Button size="sm" variant="secondary" onClick={onOpenDataDir}>
              <FolderOpen className="h-3.5 w-3.5" />
              打开
            </Button>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--fg-secondary)]">视觉打标默认算力</span>
            <InfoTip text="自动模式优先调度已启动的 Colab GPU，无云端会话时自动使用本机 DirectML 或 CPU。" />
          </div>
          <div className="grid grid-cols-3 gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-1">
            {VISION_MODES.map((item) => {
              const active = currentMode === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => onChangeVisionCompute(item.value)}
                  className={cn(
                    "rounded-sm px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                    active
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">本地模型</span>
          <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
            {models.length === 0 ? (
              <div className="py-2 text-center text-[11px] text-[var(--fg-muted)]">暂无模型状态</div>
            ) : (
              models.map((model) => (
                <div key={model.id} className="flex items-center justify-between gap-2 text-[11px]">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--fg-primary)]">{model.name}</div>
                    <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                      {model.installed
                        ? formatBytes(model.sizeBytes)
                        : model.expectedBytes
                          ? `需 ${formatBytes(model.expectedBytes)}`
                          : "待下载"}
                    </div>
                  </div>
                  {model.installed ? (
                    <Badge variant="green">已就绪</Badge>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={downloadingModelId === model.id}
                      onClick={() => onDownloadModel(model.id)}
                    >
                      <Download className="h-3 w-3" />
                      {downloadingModelId === model.id ? "下载中" : "下载"}
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        {jobs.length > 0 ? (
          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-[var(--fg-secondary)]">最近后台任务</span>
            <div className="max-h-28 space-y-1 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
              {jobs.slice(0, 5).map((job) => (
                <div key={job.id} className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate text-[var(--fg-primary)]">{job.label}</span>
                  <JobStatusBadge status={job.status} />
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
