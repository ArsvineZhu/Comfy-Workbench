import { useMemo, useState } from "react";
import type { ComputeInstanceView, HostStatus } from "@comfy-workbench/protocol";
import {
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Cpu,
  Download,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { isWorkbenchError } from "@/infra/ipc";
import { useWorkspaceNavigation } from "@/infra/navigation";
import { useOpMutation, useOpQuery } from "@/infra/query";
import {
  Badge,
  Button,
  InfoTip,
  Popover,
  PopoverContent,
  PopoverTrigger,
  cn,
  copyToClipboard,
  errorMessage,
  formatBytes,
} from "@/ui";

type VisionComputeMode = "auto" | "cloud" | "local";

const VISION_MODES: readonly VisionComputeMode[] = ["auto", "cloud", "local"];
const VISION_MODE_LABEL_KEYS: Readonly<Record<VisionComputeMode, MessageKey>> = {
  auto: "env.visionMode.auto",
  cloud: "env.visionMode.cloud",
  local: "env.visionMode.local",
};
const EMPTY_INSTANCES: readonly ComputeInstanceView[] = [];

function formatInstanceHardware(inst: ComputeInstanceView): string {
  const parts: string[] = [];
  if (inst.gpuName) parts.push(inst.gpuName);
  if (inst.vramTotalMib && inst.vramTotalMib > 0) {
    const gb = Math.round((inst.vramTotalMib / 1024) * 10) / 10;
    parts.push(`${gb} GB`);
  }
  return parts.join(" · ");
}

export interface StudioEnvironmentPopoverProps {
  readonly hostStatus: HostStatus;
}

export function StudioEnvironmentPopover({ hostStatus }: StudioEnvironmentPopoverProps) {
  const { t } = useI18n();
  const { navigateTo, notify, requestOpenTerminal } = useWorkspaceNavigation();
  const [open, setOpen] = useState(false);
  const [copiedDir, setCopiedDir] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  const computeQuery = useOpQuery("compute.status");
  const visionSpecsQuery = useOpQuery("models.visionSpecs", {}, { enabled: open });
  const modelsQuery = useOpQuery("models.list", {}, { enabled: open });
  const configQuery = useOpQuery("config.list", {}, { enabled: open });

  const instances = computeQuery.data?.instances ?? EMPTY_INSTANCES;
  const activeId = computeQuery.data?.activeId ?? "";
  const activeInstance = useMemo(
    () =>
      instances.find((inst) => inst.active || (activeId !== "" && inst.id === activeId)) ??
      instances.find((inst) => inst.online) ??
      null,
    [activeId, instances],
  );

  const verifiedMap = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const item of modelsQuery.data?.items ?? []) {
      map.set(item.spec.id, item.spec.verified);
    }
    return map;
  }, [modelsQuery.data]);

  const visionTargetEntry = useMemo(
    () => (configQuery.data ?? []).find((e) => e.descriptor.key === "compute.visionTarget"),
    [configQuery.data],
  );
  const currentVisionMode: VisionComputeMode =
    visionTargetEntry?.value === "cloud" || visionTargetEntry?.value === "local"
      ? visionTargetEntry.value
      : "auto";

  const notifyFailure = (err: unknown) => {
    if (isWorkbenchError(err)) {
      notify(err.api.message || err.api.code, "error", undefined, {
        code: err.api.code,
        traceId: err.api.traceId,
        retryable: err.api.retryable,
      });
      return;
    }
    notify(errorMessage(err), "error");
  };

  const setActiveMut = useOpMutation("compute.setActive", {
    invalidateDomains: ["compute"],
    onSuccess: (inst) => {
      notify(t("instance.switched", { name: inst.name || inst.id }));
    },
    onError: notifyFailure,
  });

  const setConfigMut = useOpMutation("config.set", {
    invalidateDomains: ["config"],
    onError: notifyFailure,
  });

  const downloadMut = useOpMutation("models.download", {
    invalidateDomains: ["models", "jobs"],
    onError: notifyFailure,
  });

  const verifyMut = useOpMutation("models.verify", {
    invalidateDomains: ["models", "compute"],
    onError: notifyFailure,
  });

  const isOnline = hostStatus.kind === "ready";
  const instanceLabel = activeInstance?.online ? activeInstance.name : t("instance.offline");
  const visionSpecs = visionSpecsQuery.data?.specs ?? [];

  const handleRefresh = () => {
    void computeQuery.refetch();
    void visionSpecsQuery.refetch();
    void modelsQuery.refetch();
    void configQuery.refetch();
  };

  const handleCopyDataDir = async () => {
    if (hostStatus.dataDir && (await copyToClipboard(hostStatus.dataDir))) {
      setCopiedDir(true);
      window.setTimeout(() => setCopiedDir(false), 1500);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="environment-popover-trigger"
          aria-label={t("env.popoverBtn")}
          className="inline-flex h-7 max-w-[14rem] min-w-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium hover:border-[var(--border-strong)]"
        >
          <span
            aria-hidden="true"
            data-online={activeInstance?.online ? "true" : "false"}
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              activeInstance?.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-quaternary)]",
            )}
          />
          <span className="hidden shrink-0 md:inline">{t("env.popoverBtn")}</span>
          <span className="truncate text-[var(--fg-secondary)]">{instanceLabel}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--fg-muted)]" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="bottom"
        align="end"
        aria-label={t("env.popoverBtn")}
        className="max-h-[min(var(--radix-popover-content-available-height,40rem),44rem)] w-[min(92vw,25rem)] space-y-4 overflow-y-auto overscroll-contain bg-[var(--bg-surface)] p-4"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold">{t("env.popoverBtn")}</h2>
          <div className="flex items-center gap-1">
            <Badge variant={isOnline ? "green" : "red"}>
              {t(isOnline ? "status.online" : "status.offline")}
            </Badge>
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={handleRefresh}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>

        <section className="space-y-2 border-b border-[var(--border-hairline)] pb-3">
          <h3 className="text-[11px] font-medium text-[var(--fg-secondary)]">
            {t("instance.title")}
          </h3>
          <div className="space-y-1.5">
            <button
              type="button"
              disabled={setActiveMut.isPending}
              onClick={() => setActiveMut.mutate({ id: "auto" })}
              className="flex w-full cursor-pointer items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-2 text-left text-xs hover:border-[var(--border-strong)]"
            >
              <span className="flex items-center gap-2 font-medium text-[var(--fg-primary)]">
                <Cpu className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("instance.auto")}</span>
              </span>
              <span className="text-[10px] text-[var(--fg-muted)]">{t("instance.autoHint")}</span>
            </button>

            {instances.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[var(--border-hairline)] px-3 py-3 text-center text-[11px] text-[var(--fg-muted)]">
                {t("instance.noneFound")}
              </div>
            ) : (
              instances.map((inst) => {
                const selected = Boolean(inst.active || (activeId !== "" && inst.id === activeId));
                const hw = formatInstanceHardware(inst);
                return (
                  <button
                    key={inst.id}
                    type="button"
                    disabled={setActiveMut.isPending}
                    aria-pressed={selected}
                    onClick={() =>
                      setActiveMut.mutate({
                        id: inst.id,
                        kind: inst.kind,
                        name: inst.name,
                        baseUrl: inst.baseUrl,
                      })
                    }
                    className={cn(
                      "flex w-full cursor-pointer items-start justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors disabled:cursor-default disabled:opacity-60",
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
                        <span className="truncate">{inst.name || inst.id}</span>
                      </div>
                      {inst.baseUrl ? (
                        <div className="tabular-mono mt-0.5 truncate text-[10px] text-[var(--fg-muted)]">
                          {inst.baseUrl}
                        </div>
                      ) : null}
                      {hw ? (
                        <div className="mt-0.5 truncate text-[10px] text-[var(--fg-secondary)]">
                          {hw}
                        </div>
                      ) : null}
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
              data-testid="env-manage-in-hub"
              onClick={() => {
                setOpen(false);
                navigateTo("hub", "compute");
              }}
            >
              {t("instance.manageInHub")}
            </Button>
          </div>
        </section>

        {hostStatus.dataDir ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--fg-secondary)]">
                {t("env.dataDir")}
              </span>
              <InfoTip text={t("env.dataDirTip")} />
            </div>
            <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
              <code className="tabular-mono flex-1 truncate text-[11px] text-[var(--fg-secondary)]">
                {hostStatus.dataDir}
              </code>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("common.copy")}
                title={t("common.copy")}
                onClick={() => void handleCopyDataDir()}
              >
                {copiedDir ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-medium text-[var(--fg-secondary)]">
                {t("env.visionCompute")}
              </span>
              {visionTargetEntry?.pendingRestart ? (
                <Badge variant="amber" title={t("prefs.mutability.restartHint")}>
                  {t("prefs.mutability.restartRequired")}
                </Badge>
              ) : null}
            </div>
            <InfoTip text={t("env.visionComputeTip")} />
          </div>
          <div className="grid grid-cols-3 gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-1">
            {VISION_MODES.map((mode) => {
              const active = currentVisionMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={active}
                  disabled={setConfigMut.isPending}
                  onClick={() => setConfigMut.mutate({ key: "compute.visionTarget", value: mode })}
                  className={cn(
                    "cursor-pointer rounded-sm px-2 py-1 text-[11px] font-medium transition-colors",
                    active
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {t(VISION_MODE_LABEL_KEYS[mode])}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">
            {t("env.localModels")}
          </span>
          <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
            {visionSpecs.length === 0 ? (
              <div className="py-2 text-center text-[11px] text-[var(--fg-muted)]">
                {t("env.noModels")}
              </div>
            ) : (
              visionSpecs.map((spec) => {
                const isReady = spec.installed;
                const isVerified = verifiedMap.get(spec.key) ?? false;
                const isVerifying = verifyMut.isPending && verifyingId === spec.key;
                const isDownloading = downloadMut.isPending && downloadingId === spec.key;

                return (
                  <div
                    key={spec.key}
                    className="flex items-center justify-between gap-2 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-[var(--fg-primary)]">
                        {spec.name}
                      </div>
                      <div className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                        {isReady
                          ? formatBytes(spec.sizeBytes)
                          : t("env.modelNeedSize", { size: formatBytes(spec.sizeBytes) })}
                      </div>
                    </div>
                    {isReady ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Badge variant="green">
                          {t(isVerified ? "env.modelVerifiedBadge" : "env.modelInstalled")}
                        </Badge>
                        <Button
                          size="sm"
                          variant="ghost"
                          data-testid={`env-verify-${spec.key}`}
                          aria-label={t("env.modelVerifyBtnAria", { name: spec.name })}
                          disabled={isVerifying}
                          onClick={() => {
                            setVerifyingId(spec.key);
                            verifyMut.mutate(
                              { id: spec.key },
                              {
                                onSuccess: (entry) => {
                                  if (entry.spec.verified) {
                                    notify(t("env.modelVerifyOk", { name: spec.name }));
                                  } else {
                                    notify(
                                      t("env.modelVerifyFailed", {
                                        name: spec.name,
                                        status: "SHA-256",
                                      }),
                                      "error",
                                    );
                                  }
                                },
                                onSettled: () => setVerifyingId(null),
                              },
                            );
                          }}
                        >
                          {isVerifying ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <ShieldCheck className="h-3 w-3" />
                          )}
                          <span>
                            {isVerifying ? t("env.modelVerifying") : t("env.modelVerify")}
                          </span>
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        data-testid={`env-download-${spec.key}`}
                        disabled={isDownloading}
                        onClick={() => {
                          setDownloadingId(spec.key);
                          downloadMut.mutate(
                            {
                              id: spec.key,
                              url: spec.url,
                              saveAs: spec.relPath,
                              expectedSha: spec.sha256,
                              expectedSize: spec.sizeBytes,
                            },
                            {
                              onSuccess: () => {
                                notify(t("env.modelDownloadStarted", { name: spec.name }));
                                requestOpenTerminal();
                              },
                              onSettled: () => setDownloadingId(null),
                            },
                          );
                        }}
                      >
                        <Download className="h-3 w-3" />
                        <span>
                          {isDownloading ? t("env.modelDownloading") : t("env.modelDownload")}
                        </span>
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
