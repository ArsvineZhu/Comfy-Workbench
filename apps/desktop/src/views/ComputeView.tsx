import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Cloud,
  Copy,
  ExternalLink,
  FolderSync,
  Link2,
  Loader2,
  Play,
  PowerOff,
  RefreshCw,
  Server,
  Share2,
  Terminal,
} from "lucide-react";
import { api, openExternalUrl } from "@/api/client";
import type { ComputePreflight, ComputeStatus, ComputeTarget, GpuPreset, JobSnapshot, StudioSettings } from "@/api/types";
import { ComputeOverviewCard } from "@/components/ComputeOverviewCard";
import { GoogleAuthDialog } from "@/components/GoogleAuthDialog";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ActionTip, InfoTip } from "@/components/ui/tooltip";
import { useAsyncAction } from "@/hooks/useAsyncAction";
import { type MessageKey, useI18n } from "@/i18n";
import { copyToClipboard } from "@/lib/clipboard";
import { cn, errorMessage } from "@/lib/utils";

interface ComputeViewProps {
  status: ComputeStatus | null;
  activeJob: JobSnapshot | null;
  onRefreshStatus: () => Promise<void>;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSnapshot) => void;
  onOpenConsole: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const TARGET_OPTIONS: Array<{ value: ComputeTarget; labelKey: MessageKey }> = [
  { value: "cloud", labelKey: "compute.target.cloud" },
  { value: "local", labelKey: "compute.target.local" },
];

export function ComputeView({
  status,
  activeJob,
  onRefreshStatus,
  onUpdateSettings,
  onStartJob,
  onOpenConsole,
  onNotify,
}: ComputeViewProps) {
  const { t } = useI18n();
  const [gpu, setGpu] = useState<GpuPreset>(status?.defaultGpu ?? "L4");
  const [profile, setProfile] = useState(status?.defaultStageProfile ?? "cunnylite");
  const [sessionName, setSessionName] = useState("");
  const sessionTouchedRef = useRef(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [localExpanded, setLocalExpanded] = useState(false);
  const [preflight, setPreflight] = useState<ComputePreflight | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"down" | "logout" | null>(null);

  const { busyKey: busy, isBusy, run } = useAsyncAction((msg) => onNotify(msg, "error"));

  const loadPreflight = () => {
    void api
      .getComputePreflight()
      .then((res) => setPreflight(res))
      .catch(() => undefined);
  };

  useEffect(() => {
    loadPreflight();
  }, []);

  useEffect(() => {
    if (!status) {
      return;
    }
    setGpu(status.defaultGpu);
    setProfile(status.defaultStageProfile);
    if (!sessionTouchedRef.current) {
      const firstColab = status.instances.find((i) => i.kind === "colab");
      if (firstColab) {
        setSessionName(firstColab.name);
      }
    }
  }, [status]);

  const effectiveSession = sessionName.trim() || `comfy-${gpu.toLowerCase()}`;
  const colabInstances = (status?.instances ?? []).filter((i) => i.kind === "colab");
  const localInstances = (status?.instances ?? []).filter((i) => i.kind === "local");
  const isJobRunning = activeJob?.status === "running";

  const runAction = (key: string, fn: () => Promise<void>) =>
    run(key, async () => {
      await fn();
      await onRefreshStatus();
      loadPreflight();
    });

  const openUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]/80 px-4">
        <div className="flex items-center gap-2">
          <h1 className="text-sm font-semibold tracking-tight">{t("compute.title")}</h1>
          <InfoTip text={t("compute.tip")} />
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
            {TARGET_OPTIONS.map((opt) => {
              const active = (status?.defaultTarget ?? "cloud") === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => void onUpdateSettings({ computeTarget: opt.value })}
                  className={cn(
                    "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                    active
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>

          <Button size="sm" variant="secondary" disabled={isBusy} onClick={() => void runAction("refresh", onRefreshStatus)}>
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
            {t("common.refresh")}
          </Button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-[1160px] space-y-4">
          <ComputeOverviewCard
            preflight={preflight}
            status={status}
            colabCount={colabInstances.length}
            busy={isBusy}
            jobRunning={isJobRunning}
            onAuthAction={(authOk) => (authOk ? setConfirmAction("logout") : setAuthOpen(true))}
            onCreateSshKey={() =>
              void runAction("ssh-key", async () => {
                await api.createSshKey();
                onNotify(t("compute.sshCreated"));
              })
            }
            onFetchModels={() =>
              void runAction("fetch-models", async () => {
                const { job } = await api.colabFetchModels({});
                onStartJob(job);
              })
            }
          />

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px] items-start">
            <div className="space-y-4 min-w-0">
              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <div className="flex items-center gap-2">
                    <Cloud className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                    <CardTitle>{t("compute.panelTitle")}</CardTitle>
                  </div>
                  <Badge variant={status === null ? "outline" : status.colabAvailable ? "green" : "amber"}>
                    {status === null
                      ? t("common.checking")
                      : status.colabAvailable
                        ? t("compute.quotaReady")
                        : t("compute.quotaMissing")}
                  </Badge>
                </CardHeader>

                <CardContent className="pt-3 space-y-3">
                  {status?.usageError ? (
                    <div className="rounded-md border border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs text-[var(--geist-amber)]">
                      {status.usageError}
                    </div>
                  ) : null}

                  <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
                    <div className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="text-xs text-[var(--fg-secondary)]">{t("compute.gpuSpec")}</span>
                      <div className="w-44">
                        <Select
                          value={gpu}
                          onValueChange={(v) => {
                            const next = v as GpuPreset;
                            setGpu(next);
                            void onUpdateSettings({ defaultGpu: next });
                          }}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="L4">NVIDIA L4</SelectItem>
                            <SelectItem value="A100">NVIDIA A100</SelectItem>
                            <SelectItem value="T4">NVIDIA T4</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="text-xs text-[var(--fg-secondary)]">Stage Profile</span>
                      <Input
                        value={profile}
                        onChange={(e) => setProfile(e.target.value)}
                        onBlur={() => profile.trim() && void onUpdateSettings({ defaultStageProfile: profile.trim() })}
                        placeholder="cunnylite"
                        className="w-44"
                      />
                    </div>

                    <div className="flex items-center justify-between gap-4 px-3 py-2">
                      <span className="text-xs text-[var(--fg-secondary)]">{t("compute.sessionName")}</span>
                      <Input
                        value={sessionName}
                        onChange={(e) => {
                          sessionTouchedRef.current = true;
                          setSessionName(e.target.value);
                        }}
                        placeholder={`comfy-${gpu.toLowerCase()}`}
                        className="w-44"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <ActionTip text={t("compute.startColabTip")}>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={isBusy || isJobRunning}
                        onClick={() =>
                          void runAction("up", async () => {
                            const { job } = await api.colabUp({
                              gpu,
                              session: effectiveSession,
                              profile: profile.trim() || undefined,
                            });
                            onStartJob(job);
                          })
                        }
                      >
                        {busy === "up" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        {t("compute.startColab")}
                      </Button>
                    </ActionTip>

                    <ActionTip text={t("compute.reconnectTunnelTip")}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction("tunnel", async () => {
                            const res = await api.colabTunnel({ session: effectiveSession });
                            onNotify(
                              res.online
                                ? t("compute.tunnelOnline", { url: res.url })
                                : t("compute.tunnelPending", { url: res.url }),
                            );
                          })
                        }
                      >
                        <Link2 className="h-3.5 w-3.5" />
                        {t("compute.reconnectTunnel")}
                      </Button>
                    </ActionTip>

                    <ActionTip text={t("compute.hotSyncTip")}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy || isJobRunning}
                        onClick={() =>
                          void runAction("sync", async () => {
                            const { job } = await api.colabSync({ session: effectiveSession });
                            onStartJob(job);
                          })
                        }
                      >
                        <FolderSync className="h-3.5 w-3.5" />
                        {t("compute.hotSync")}
                      </Button>
                    </ActionTip>

                    <ActionTip text={t("compute.shareLinkTip")}>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction("share", async () => {
                            const res = await api.colabShare({ session: effectiveSession });
                            setShareUrl(res.url);
                            onNotify(t("compute.shareCreated"));
                          })
                        }
                      >
                        <Share2 className="h-3.5 w-3.5" />
                        {t("compute.shareLink")}
                      </Button>
                    </ActionTip>

                    <Button
                      size="sm"
                      variant="destructive"
                      className="ml-auto"
                      disabled={isBusy || colabInstances.length === 0}
                      onClick={() => setConfirmAction("down")}
                    >
                      <PowerOff className="h-3.5 w-3.5" />
                      {t("compute.releaseSession")}
                    </Button>
                  </div>

                  {shareUrl ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--geist-blue)]/35 bg-[var(--geist-blue-soft)] px-3 py-2 text-xs">
                      <code className="truncate tabular-mono text-[var(--fg-primary)]">{shareUrl}</code>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => void copyToClipboard(shareUrl).then(() => onNotify(t("compute.linkCopied")))}
                        >
                          <Copy className="h-3 w-3" />
                          {t("common.copy")}
                        </Button>
                        <Button size="sm" variant="primary" onClick={() => void openUrl(shareUrl)}>
                          <ExternalLink className="h-3 w-3" />
                          {t("common.open")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              {activeJob && !activeJob.kind.startsWith("lora-") ? (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    {activeJob.status === "running" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--geist-blue)] shrink-0" />
                    ) : (
                      <Terminal className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
                    )}
                    <span className="truncate font-medium text-[var(--fg-primary)]">{activeJob.label}</span>
                    <JobStatusBadge status={activeJob.status} />
                  </div>
                  <Button size="sm" variant="secondary" onClick={onOpenConsole}>
                    <Terminal className="h-3 w-3" />
                    {t("job.openConsole")}
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="space-y-4 min-w-0">
              <Card>
                <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
                  <CardTitle>{t("compute.instancesTitle")}</CardTitle>
                  <Badge variant="outline">
                    {t("compute.instancesCount", { count: (status?.instances ?? []).length })}
                  </Badge>
                </CardHeader>
                <CardContent className="pt-3 space-y-2">
                  {(status?.instances ?? []).length === 0 ? (
                    <div className="py-6 text-center text-xs text-[var(--fg-muted)]">{t("compute.noInstances")}</div>
                  ) : (
                    [...colabInstances, ...localInstances].map((inst) => (
                      <div
                        key={`${inst.kind}-${inst.name}-${inst.url}`}
                        className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              aria-hidden="true"
                              className={`h-2 w-2 shrink-0 rounded-full ${inst.online ? "bg-[var(--geist-green)]" : "bg-[var(--fg-muted)]"}`}
                            />
                            <span className="truncate text-xs font-semibold text-[var(--fg-primary)]">{inst.name}</span>
                            <Badge variant={inst.kind === "colab" ? "blue" : "default"}>
                              {inst.kind === "colab" ? t("compute.cloudBadge") : t("compute.localBadge")}
                            </Badge>
                          </div>
                          <Button size="sm" variant="secondary" disabled={!inst.url} onClick={() => inst.url && void openUrl(inst.url)}>
                            <ExternalLink className="h-3 w-3" />
                            {t("compute.openComfy")}
                          </Button>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <Badge variant={inst.online ? "green" : "outline"}>
                            {inst.online ? t("compute.online") : t("compute.offline")}
                          </Badge>
                          {inst.online ? (
                            <>
                              <Badge variant="outline">Checkpoint {inst.checkpoints.length}</Badge>
                              <Badge variant="outline">LoRA {inst.loras.length}</Badge>
                            </>
                          ) : null}
                          {inst.url ? <code className="truncate tabular-mono text-[10px] text-[var(--fg-muted)]">{inst.url}</code> : null}
                        </div>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>

              <Collapsible open={localExpanded} onOpenChange={setLocalExpanded}>
                <Card>
                  <CollapsibleTrigger asChild>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-semibold text-[var(--fg-primary)] hover:bg-[var(--bg-elevated)] rounded-lg cursor-pointer"
                    >
                      <div className="flex items-center gap-2">
                        <Server className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                        <span>{t("compute.localFallbackTitle")}</span>
                        <Badge variant={status?.localConfig?.installed ? "default" : "outline"}>
                          {status === null
                            ? t("common.checking")
                            : status.localConfig?.installed
                              ? `${status.localConfig.port}`
                              : t("compute.unconfigured")}
                        </Badge>
                      </div>
                      <ChevronDown className={`h-4 w-4 text-[var(--fg-muted)] transition-transform ${localExpanded ? "rotate-180" : ""}`} />
                    </button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <CardContent className="pt-2 space-y-3 border-t border-[var(--border-hairline)]">
                      {status?.localConfig ? (
                        <div className="break-all rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2 tabular-mono text-[10px] text-[var(--fg-secondary)]">
                          {status.localConfig.comfyRoot}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={isBusy || !status?.localConfig?.installed}
                          onClick={() =>
                            void runAction("local-start", async () => {
                              const res = await api.localStart();
                              onNotify(
                                res.alreadyRunning
                                  ? t("compute.localRunning", { url: res.url })
                                  : t("compute.localStarted", { url: res.url }),
                              );
                            })
                          }
                        >
                          <Play className="h-3.5 w-3.5" />
                          {t("compute.startLocal")}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isBusy || isJobRunning || !status?.localConfig?.installed}
                          onClick={() =>
                            void runAction("local-sync", async () => {
                              const { job } = await api.localSync();
                              onStartJob(job);
                            })
                          }
                        >
                          <FolderSync className="h-3.5 w-3.5" />
                          {t("compute.syncLocal")}
                        </Button>
                      </div>
                    </CardContent>
                  </CollapsibleContent>
                </Card>
              </Collapsible>
            </div>
          </div>
        </div>
      </div>

      <GoogleAuthDialog
        open={authOpen}
        onOpenChange={setAuthOpen}
        onAuthenticated={() => {
          loadPreflight();
          void onRefreshStatus();
        }}
        onNotify={onNotify}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        onOpenChange={(open) => !open && setConfirmAction(null)}
        title={confirmAction === "down" ? t("compute.confirmDownTitle") : t("compute.confirmLogoutTitle")}
        description={
          confirmAction === "down"
            ? t("compute.confirmDownDesc", { session: effectiveSession })
            : t("compute.confirmLogoutDesc")
        }
        confirmLabel={confirmAction === "down" ? t("compute.confirmDownBtn") : t("compute.confirmLogoutBtn")}
        onConfirm={() => {
          if (confirmAction === "down") {
            void runAction("down", async () => {
              const res = await api.colabDown({ session: effectiveSession });
              onNotify(
                res.stopped.length > 0
                  ? t("compute.downStopped", { sessions: res.stopped.join(", ") })
                  : t("compute.downNone"),
              );
            });
          } else if (confirmAction === "logout") {
            void runAction("auth-logout", async () => {
              await api.authLogout();
              setAuthOpen(true);
            });
          }
        }}
      />
    </div>
  );
}
