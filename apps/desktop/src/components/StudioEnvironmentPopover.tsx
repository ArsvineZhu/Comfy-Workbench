import { useState } from "react";
import { Download, FolderOpen, HardDrive, RefreshCw, SlidersHorizontal } from "lucide-react";
import type { JobSummary, ModelStatus, SystemInfo, VisionComputeMode } from "@/api/system";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n";
import { canOpenLocalPath } from "@/lib/platform";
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

const VISION_MODES: Array<{ value: VisionComputeMode; labelKey: MessageKey }> = [
  { value: "auto", labelKey: "env.visionMode.auto" },
  { value: "cloud", labelKey: "env.visionMode.cloud" },
  { value: "local", labelKey: "env.visionMode.local" },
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
  const { t } = useI18n();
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
            <span className="truncate font-medium">{t("env.popoverBtn")}</span>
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

      <PopoverContent side="bottom" align="end" sideOffset={8} className="w-[360px] space-y-4 p-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <HardDrive className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
            <span className="text-xs font-semibold">{t("env.title")}</span>
          </div>
          <div className="flex items-center gap-1">
            <Badge variant={online ? "green" : "red"}>{online ? t("env.online") : t("env.offline")}</Badge>
            <Button size="icon-sm" variant="ghost" onClick={onRefresh} aria-label={t("common.refresh")}>
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("env.dataDir")}</span>
            <InfoTip text={t("env.dataDirTip")} />
          </div>
          <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
            <code className="flex-1 truncate tabular-mono text-[11px] text-[var(--fg-secondary)]">
              {systemInfo?.dataDir ?? "./studio_data"}
            </code>
            {canOpenLocalPath() ? (
              <Button size="sm" variant="secondary" onClick={onOpenDataDir}>
                <FolderOpen className="h-3.5 w-3.5" />
                {t("common.open")}
              </Button>
            ) : null}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("env.visionCompute")}</span>
            <InfoTip text={t("env.visionComputeTip")} />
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
                  {t(item.labelKey)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("env.localModels")}</span>
          <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
            {models.length === 0 ? (
              <div className="py-2 text-center text-[11px] text-[var(--fg-muted)]">{t("env.noModels")}</div>
            ) : (
              models.map((model) => (
                <div key={model.id} className="flex items-center justify-between gap-2 text-[11px]">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--fg-primary)]">{model.name}</div>
                    <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                      {model.installed
                        ? formatBytes(model.sizeBytes)
                        : model.expectedBytes
                          ? t("env.modelNeedSize", { size: formatBytes(model.expectedBytes) })
                          : t("env.modelPending")}
                    </div>
                  </div>
                  {model.installed ? (
                    <Badge variant="green">{t("env.modelInstalled")}</Badge>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={downloadingModelId === model.id}
                      onClick={() => onDownloadModel(model.id)}
                    >
                      <Download className="h-3 w-3" />
                      {downloadingModelId === model.id ? t("env.modelDownloading") : t("env.modelDownload")}
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        {jobs.length > 0 ? (
          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("env.recentJobs")}</span>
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
