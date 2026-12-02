import { useState } from "react";
import { Download, FolderOpen, HardDrive, Loader2, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { JobSummary, ModelStatus, StudioSettings, SystemInfo, VisionComputeMode } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { InfoTip } from "@/components/ui/tooltip";
import { cn, formatBytes } from "@/lib/utils";

interface FloatingStatusPillProps {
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
  { value: "auto", label: "自动优先云端" },
  { value: "cloud", label: "仅云端" },
  { value: "local", label: "仅本机" },
];

export function FloatingStatusPill({
  online,
  systemInfo,
  models,
  jobs,
  downloadingModelId,
  onOpenDataDir,
  onChangeVisionCompute,
  onDownloadModel,
  onRefresh,
}: FloatingStatusPillProps) {
  const [open, setOpen] = useState(false);
  const runningJobs = jobs.filter((job) => job.status === "running");
  const settings: StudioSettings | undefined = systemInfo?.settings;
  const missingModels = models.filter((m) => !m.installed).length;

  return (
    <div className="fixed bottom-4 right-4 z-40">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              "inline-flex h-8 items-center gap-2 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 text-xs text-[var(--fg-primary)] shadow-lg backdrop-blur-md transition-colors hover:border-[var(--fg-muted)] cursor-pointer",
              open && "border-[var(--geist-blue)]",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "h-2 w-2 rounded-full",
                !online
                  ? "bg-[var(--geist-red)]"
                  : runningJobs.length > 0
                    ? "bg-[var(--geist-blue)]"
                    : "bg-[var(--geist-green)]",
              )}
            />
            {runningJobs.length > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-[var(--geist-blue)]">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span className="tabular-mono">任务 {runningJobs.length}</span>
              </span>
            ) : (
              <span>{online ? "就绪" : "离线"}</span>
            )}
            {missingModels > 0 ? <Badge variant="amber">{missingModels} 待下载</Badge> : null}
            <SlidersHorizontal className="h-3 w-3 text-[var(--fg-muted)]" />
          </button>
        </PopoverTrigger>

        <PopoverContent align="end" side="top" className="w-[360px] space-y-4 p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <HardDrive className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
              <span className="text-xs font-semibold">运行环境与便携存储</span>
            </div>
            <div className="flex items-center gap-1">
              <Badge variant={online ? "green" : "red"}>{online ? "控制面在线" : "离线"}</Badge>
              <Button size="icon-sm" variant="ghost" onClick={onRefresh} aria-label="刷新环境状态">
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--fg-secondary)]">便携数据目录</span>
              <InfoTip text="所有模型、SQLite 数据库、素材缓存与 LoRA 工程均自包含在此目录，不写入系统盘。" />
            </div>
            <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
              <code className="flex-1 truncate tabular-mono text-[11px] text-[var(--fg-secondary)]">
                {systemInfo?.dataDir ?? "./studio_data"}
              </code>
              <Button size="sm" variant="secondary" onClick={onOpenDataDir}>
                <FolderOpen className="h-3.5 w-3.5" />
                打开目录
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--fg-secondary)]">视觉打标算力</span>
              <InfoTip text="自动模式优先调度已运行的 Colab GPU，无云端会话时自动降级到本机 DirectML 或 CPU。" />
            </div>
            <div className="grid grid-cols-3 gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-1">
              {VISION_MODES.map((item) => {
                const active = (settings?.visionCompute ?? "auto") === item.value;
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
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--fg-secondary)]">本地模型</span>
              <InfoTip text="模型权重存放在便携数据目录的 models 子文件夹，仅在本地推理或词库注释时按需加载。" />
            </div>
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
                    <Badge
                      variant={
                        job.status === "running"
                          ? "blue"
                          : job.status === "succeeded"
                            ? "green"
                            : job.status === "cancelled"
                              ? "amber"
                              : "red"
                      }
                    >
                      {job.status}
                    </Badge>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
    </div>
  );
}
