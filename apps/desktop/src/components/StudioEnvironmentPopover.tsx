import { useState } from "react";
import { ChevronDown, Cloud, Cpu, Download, FolderOpen, Laptop, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import type { InstanceHardware, StudioInstancesResponse } from "@/api/compute";
import type { JobSummary, ModelEntry, SystemInfo, VisionComputeMode } from "@/api/system";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n";
import { canOpenLocalPath } from "@/lib/platform";
import { DEFAULT_COMPUTE } from "@/lib/settings";
import { cn, formatBytes } from "@/lib/utils";

interface StudioEnvironmentPopoverProps {
  instancesState: StudioInstancesResponse | null;
  onSelectInstance: (url: string | null) => void;
  onOpenCompute: () => void;
  online: boolean;
  systemInfo: SystemInfo | null;
  models: ModelEntry[];
  jobs: JobSummary[];
  downloadingModelId: string | null;
  verifyingModelId?: string | null;
  onOpenDataDir: () => void;
  onChangeVisionCompute: (mode: VisionComputeMode) => void;
  onDownloadModel: (id: string) => void;
  onVerifyModel?: (id: string) => void;
  onOpen: () => void;
  onRefresh: () => void;
}

const VISION_MODES: Array<{ value: VisionComputeMode; labelKey: MessageKey }> = [
  { value: "auto", labelKey: "env.visionMode.auto" },
  { value: "cloud", labelKey: "env.visionMode.cloud" },
  { value: "local", labelKey: "env.visionMode.local" },
];

function formatHardwareHint(hardware: InstanceHardware[]): string {
  const first = hardware[0];
  if (!first) {
    return "";
  }
  const vramTotal = first.vramTotalBytes ?? 0;
  const gb = vramTotal > 0 ? `${Math.round(vramTotal / (1024 * 1024 * 1024))} GB` : "";
  return [first.name, gb].filter(Boolean).join(" · ");
}

export function StudioEnvironmentPopover({
  instancesState,
  onSelectInstance,
  onOpenCompute,
  online,
  systemInfo,
  models,
  jobs,
  downloadingModelId,
  verifyingModelId = null,
  onOpenDataDir,
  onChangeVisionCompute,
  onDownloadModel,
  onVerifyModel,
  onOpen,
  onRefresh,
}: StudioEnvironmentPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const activeInstance = instancesState?.active;
  const instances = instancesState?.instances ?? [];
  const instanceLabel = activeInstance?.online ? activeInstance.name : t("instance.offline");
  const currentMode = systemInfo?.settings.visionCompute ?? DEFAULT_COMPUTE.visionCompute;

  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) onOpen();
    }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("env.popoverBtn")}
          className="inline-flex h-7 max-w-[14rem] min-w-0 items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium hover:border-[var(--border-strong)] cursor-pointer"
        >
          <span
            aria-hidden="true"
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              activeInstance?.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
            )}
          />
          <span className="hidden md:inline shrink-0">{t("env.popoverBtn")}</span>
          <span className="truncate text-[var(--fg-secondary)]">{instanceLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--fg-muted)]" />
        </button>
      </PopoverTrigger>

      <PopoverContent side="bottom" align="end" aria-label={t("env.popoverBtn")}
        className="w-[min(92vw,25rem)] max-h-[min(var(--radix-popover-content-available-height),44rem)] space-y-4 overflow-y-auto overscroll-contain bg-[var(--bg-surface)] p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold">{t("env.popoverBtn")}</h2>
          <div className="flex items-center gap-1">
            <Badge variant={online ? "green" : "red"}>{t(online ? "status.online" : "status.offline")}</Badge>
            <Button size="icon-sm" variant="ghost" onClick={onRefresh} aria-label={t("common.refresh")}>
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <section className="space-y-2 border-b border-[var(--border-hairline)] pb-3">
          <h3 className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("instance.title")}</h3>
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => onSelectInstance(null)}
              className="flex w-full items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-2 text-left text-xs hover:border-[var(--border-strong)] cursor-pointer"
            >
              <span className="flex items-center gap-2 font-medium text-[var(--fg-primary)]">
                <Cpu className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                {t("instance.auto")}
              </span>
              <span className="text-[10px] text-[var(--fg-muted)]">{t("instance.autoHint")}</span>
            </button>

            {instances.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-3 text-center text-[11px] text-[var(--fg-muted)]">
                {t("instance.noneFound")}
              </div>
            ) : (
              instances.map((inst) => {
                const selected = Boolean(activeInstance?.url && inst.url.replace(/\/$/, "") === activeInstance.url.replace(/\/$/, ""));
                const hw = formatHardwareHint(inst.hardware);
                return (
                  <button
                    key={inst.id}
                    type="button"
                    onClick={() => onSelectInstance(inst.url)}
                    disabled={!inst.url}
                    aria-pressed={selected}
                    className={cn(
                      "flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer disabled:cursor-default disabled:opacity-60",
                      selected
                        ? "border-[var(--geist-blue)]/50 bg-[var(--geist-blue-soft)]"
                        : "border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)]",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--fg-primary)]">
                        {inst.kind === "colab" ? (
                          <Cloud className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
                        ) : (
                          <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--fg-secondary)]" />
                        )}
                        <span className="truncate">{inst.name}</span>
                      </div>
                      <div className="mt-0.5 truncate text-[10px] tabular-mono text-[var(--fg-muted)]">{inst.url}</div>
                      {hw ? <div className="mt-0.5 truncate text-[10px] text-[var(--fg-secondary)]">{hw}</div> : null}
                    </div>
                    <span
                      className={cn(
                        "mt-1 h-2 w-2 shrink-0 rounded-full",
                        inst.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
                      )}
                    />
                  </button>
                );
              })
            )}
          </div>

          <div className="flex items-center justify-end">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setOpen(false);
                onOpenCompute();
              }}
            >
              {t("instance.manageInHub")}
            </Button>
          </div>
        </section>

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
                  aria-pressed={active}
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
              models.map((model) => {
                const isReady = model.status === "OK";
                const isVerifying = verifyingModelId === model.id;
                return (
                  <div key={model.id} className="flex items-center justify-between gap-2 text-[11px]">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-[var(--fg-primary)]">{model.name}</div>
                      <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                        {isReady
                          ? model.actualBytes !== undefined
                            ? formatBytes(model.actualBytes)
                            : t("env.modelInstalled")
                          : model.expectedBytes !== undefined
                            ? t("env.modelNeedSize", { size: formatBytes(model.expectedBytes) })
                            : t("env.modelPending")}
                      </div>
                    </div>
                    {isReady ? (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Badge variant="green">{t("env.modelInstalled")}</Badge>
                        {onVerifyModel ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={t("env.modelVerifyBtnAria", { name: model.name })}
                            disabled={isVerifying}
                            onClick={() => onVerifyModel(model.id)}
                          >
                            {isVerifying ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <ShieldCheck className="h-3 w-3" />
                            )}
                            {isVerifying ? t("env.modelVerifying") : t("env.modelVerify")}
                          </Button>
                        ) : null}
                      </div>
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
                );
              })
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
