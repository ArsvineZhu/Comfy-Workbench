import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ComputeStatusSummary, InstanceDescriptor } from "@comfy-workbench/protocol";
import { Cloud, Download, ExternalLink, KeyRound, Plus, RefreshCw, Server, ShieldAlert } from "lucide-react";
import { workbenchApi } from "@/api/http";
import { hubQueries, runtimeKeys } from "@/api/hubQueries";
import {
  type ComputeTarget,
  type GpuPreset,
  isComputeJobKind,
  isJobActiveStatus,
  isLoraJobKind,
  type JobSnapshot,
  type JobSummary,
  type StudioSettings,
} from "@/api/system";
import { ActiveJobBanner } from "@/components/ActiveJobBanner";
import { ComputeCreateColabDialog } from "@/components/ComputeCreateColabDialog";
import { ComputeInstanceCard } from "@/components/ComputeInstanceCard";
import { GoogleAuthDialog } from "@/components/GoogleAuthDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { type MessageKey, useI18n } from "@/i18n";
import { DEFAULT_COMPUTE } from "@/lib/appearance";
import { getCachedBackendConfigSync, openExternalUrl } from "@/lib/platform";
import { errorMessage } from "@/lib/utils";
import { HubPageHeader } from "./HubPageHeader";
import "@/styles/views/ComputeView.css";

interface ComputeViewProps {
  status: ComputeStatusSummary | null;
  settings: StudioSettings | null;
  activeInstanceUrl?: string;
  activeJob: JobSnapshot | null;
  onSelectInstance?: (url: string | null) => void;
  onRefreshStatus: () => Promise<void>;
  onUpdateSettings: (patch: Partial<StudioSettings>) => Promise<void>;
  onStartJob: (job: JobSummary) => void;
  onOpenConsole: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const TARGET_OPTIONS: Array<{ value: ComputeTarget; labelKey: MessageKey }> = [
  { value: "cloud", labelKey: "compute.target.cloud" },
  { value: "local", labelKey: "compute.target.local" },
];

function resolveWebShortcutUrl(): string {
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    return window.location.origin;
  }
  const baseUrl = getCachedBackendConfigSync()?.baseUrl?.trim();
  return baseUrl ? `${baseUrl.replace(/\/+$/, "")}/` : "http://127.0.0.1:8199/";
}

function normalizeUrl(url: string | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

export function ComputeView({
  status,
  settings,
  activeInstanceUrl,
  activeJob,
  onSelectInstance,
  onRefreshStatus,
  onUpdateSettings,
  onStartJob,
  onOpenConsole,
  onNotify,
}: ComputeViewProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [profile, setProfile] = useState(
    settings?.defaultStageProfile ?? DEFAULT_COMPUTE.defaultStageProfile,
  );
  const [stageInclude, setStageInclude] = useState<string[]>(() =>
    (settings?.defaultStageInclude ?? DEFAULT_COMPUTE.defaultStageInclude)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const [stageDriveLoras, setStageDriveLoras] = useState<boolean>(
    (settings?.defaultStageDriveLoras ?? DEFAULT_COMPUTE.defaultStageDriveLoras) !== "off",
  );
  const [shareBySession, setShareBySession] = useState<Record<string, string>>({});
  const [createColabOpen, setCreateColabOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [releaseTarget, setReleaseTarget] = useState<string | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);

  const preflightQuery = useQuery(hubQueries.preflight());
  const preflight = preflightQuery.data ?? null;
  const [busy, setBusy] = useState<string | null>(null);
  const isBusy = busy !== null;
  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setBusy(null);
    }
  }, [onNotify]);

  useEffect(() => {
    if (settings) {
      setProfile(settings.defaultStageProfile);
      setStageInclude(
        settings.defaultStageInclude
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      setStageDriveLoras(settings.defaultStageDriveLoras !== "off");
    }
  }, [settings]);

  const stageCatalog = status?.stageCatalog;
  const effectiveProfile = useMemo(() => {
    if (stageCatalog && stageCatalog.profiles.length > 0) {
      if (stageCatalog.profiles.some((item) => item.id === profile)) {
        return profile;
      }
      return stageCatalog.defaultProfile;
    }
    return profile;
  }, [profile, stageCatalog]);

  const dedupedStageInclude = useMemo(() => {
    const baseOption = stageCatalog?.profiles.find((item) => item.id === effectiveProfile);
    if (!baseOption) {
      return stageInclude;
    }
    const baseSet = new Set(baseOption.modelIds);
    return stageInclude.filter((id) => !baseSet.has(id));
  }, [effectiveProfile, stageCatalog?.profiles, stageInclude]);

  const authOk = Boolean(preflight?.googleAuth.authenticated || status?.colabAuth.authenticated);
  const sshReady = Boolean(preflight?.sshKey.ready);
  const setupIncomplete = preflight !== null && (!authOk || !sshReady);
  const isJobRunning = isComputeJobKind(activeJob?.kind) && isJobActiveStatus(activeJob?.status);
  const normalizedActiveUrl = normalizeUrl(activeInstanceUrl);

  const colabInstances = useMemo(() => {
    const list = (status?.instances ?? []).filter((i) => i.kind === "colab");
    return [...list].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [status?.instances]);

  const localInstance = useMemo<InstanceDescriptor>(() => {
    const discovered = (status?.instances ?? []).find((i) => i.kind === "local");
    if (discovered) {
      return discovered;
    }
    const port = status?.localConfig?.port ?? 8188;
    const listen = status?.localConfig?.listen || "127.0.0.1";
    return {
      id: "local",
      kind: "local",
      name: t("compute.localTitle"),
      url: status?.localConfig?.installed ? `http://${listen}:${port}` : "",
      online: Boolean(status?.localManagedRunning),
      managed: true,
      hardware: [],
    };
  }, [status?.instances, status?.localConfig, status?.localManagedRunning, t]);

  const patchLocalCache = useCallback((updater: (prev: ComputeStatusSummary) => ComputeStatusSummary) => {
    queryClient.setQueryData<ComputeStatusSummary>(runtimeKeys.instances, (prev) => (prev ? updater(prev) : prev));
  }, [queryClient]);

  const runAction = (key: string, fn: () => Promise<void>) =>
    run(key, async () => {
      await fn();
      await onRefreshStatus();
      void preflightQuery.refetch();
    });

  const openUrl = async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    }
  };

  const handleSetActive = (url: string) => {
    if (onSelectInstance) {
      onSelectInstance(url);
      return;
    }
    void runAction("set-active", async () => {
      await workbenchApi.compute.setActiveInstance(url);
    });
  };

  const quotaLabel = !authOk
    ? t("compute.quotaPillMissing")
    : status?.colabUsage
      ? t("compute.quotaPillOk", {
          balance: status.colabUsage.balance.toFixed(1),
          hours: status.colabUsage.estimatedHours ?? "-",
        })
      : t("compute.quotaPillAuthOnly");

  const webUrl = resolveWebShortcutUrl();
  const gpuDefault: GpuPreset = settings?.defaultGpu ?? DEFAULT_COMPUTE.defaultGpu;

  return (
    <div className="flex flex-1 flex-col gap-4 min-h-0 overflow-hidden">
      <HubPageHeader
        icon={Cloud}
        title={t("compute.title")}
        tip={t("compute.tip")}
        context={
          <button
            type="button"
            onClick={() => (authOk ? setConfirmLogout(true) : setAuthOpen(true))}
            className="compute-quota-pill"
          >
            <KeyRound className="h-3 w-3 shrink-0" />
            <span>{quotaLabel}</span>
          </button>
        }
      >
        <Button
          size="sm"
          variant="secondary"
          disabled={isBusy}
          onClick={() => void runAction("refresh", onRefreshStatus)}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
          {t("common.refresh")}
        </Button>

        <Button
          size="sm"
          variant="primary"
          disabled={isBusy || isJobRunning}
          onClick={() => setCreateColabOpen(true)}
        >
          <Plus className="h-3.5 w-3.5" />
          {t("compute.newColabBtn")}
        </Button>
      </HubPageHeader>

      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        <div className="mx-auto max-w-[1040px] space-y-4 pb-8">
          {setupIncomplete ? (
            <div className="compute-setup-banner">
              <div className="compute-setup-banner__text">
                <ShieldAlert className="h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
                <div>
                  <div className="compute-setup-banner__title">{t("compute.setupNeededTitle")}</div>
                  <div className="compute-setup-banner__desc">{t("compute.setupNeededDesc")}</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {!authOk ? (
                  <Button size="sm" variant="primary" disabled={isBusy} onClick={() => setAuthOpen(true)}>
                    <KeyRound className="h-3.5 w-3.5" />
                    {t("compute.login")}
                  </Button>
                ) : null}
                {!sshReady ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() =>
                      void runAction("ssh-key", async () => {
                        await workbenchApi.compute.createSshKey();
                        onNotify(t("compute.sshCreated"));
                      })
                    }
                  >
                    {t("compute.generateKey")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {status?.colabUsageError ? (
            <div className="rounded-md border border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs text-[var(--geist-amber)]">
              {status.colabUsageError}
            </div>
          ) : null}

          {activeJob && !isLoraJobKind(activeJob.kind) ? (
            <ActiveJobBanner
              job={activeJob}
              onOpenConsole={onOpenConsole}
              className="bg-[var(--bg-surface)] px-3.5 py-2.5"
            />
          ) : null}

          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold text-[var(--fg-primary)]">{t("compute.instancesTitle")}</h2>
                <Badge variant="outline">
                  {t("compute.instancesCount", { count: colabInstances.length + 1 })}
                </Badge>
              </div>
              {onSelectInstance && normalizedActiveUrl ? (
                <Button size="sm" variant="ghost" onClick={() => onSelectInstance(null)}>
                  {t("compute.autoSelectActive")}
                </Button>
              ) : null}
            </div>

            {colabInstances.length === 0 ? (
              <Card className="border-dashed">
                <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-[var(--fg-primary)]">
                      {t("compute.colabEmptyTitle")}
                    </div>
                    <div className="text-[11px] text-[var(--fg-muted)]">
                      {t("compute.colabEmptyDesc")}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={isBusy || isJobRunning}
                    onClick={() => setCreateColabOpen(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("compute.newColabBtn")}
                  </Button>
                </CardContent>
              </Card>
            ) : null}

            <div className="space-y-3">
              {colabInstances.map((inst) => {
                const sessionKey = (inst.sessionName || inst.name).trim();
                const isActiveTarget =
                  Boolean(normalizedActiveUrl) && normalizeUrl(inst.url) === normalizedActiveUrl;
                return (
                  <ComputeInstanceCard
                    key={`${inst.id}-${inst.url}`}
                    instance={inst}
                    isActiveTarget={isActiveTarget}
                    shareUrl={shareBySession[sessionKey] ?? null}
                    isBusy={isBusy}
                    isJobRunning={isJobRunning}
                    onSetActive={handleSetActive}
                    onOpenUrl={(url) => void openUrl(url)}
                    onReconnectTunnel={(sess) =>
                      void runAction(`tunnel-${sess}`, async () => {
                        const res = await workbenchApi.compute.colabTunnel({ session: sess });
                        const url = res.url ?? "";
                        onNotify(
                          res.online ? t("compute.tunnelOnline", { url }) : t("compute.tunnelPending", { url }),
                        );
                      })
                    }
                    onHotSync={(sess) =>
                      void runAction(`sync-${sess}`, async () => {
                        onStartJob(await workbenchApi.compute.colabSync({ session: sess }));
                      })
                    }
                    onCreateShare={(sess) =>
                      void runAction(`share-${sess}`, async () => {
                        const res = await workbenchApi.compute.colabShare({ session: sess });
                        setShareBySession((prev) => ({ ...prev, [sess]: res.url }));
                        onNotify(t("compute.shareCreated"));
                      })
                    }
                    onRequestRelease={(sess) => setReleaseTarget(sess)}
                    onNotify={(msg) => onNotify(msg)}
                  />
                );
              })}

              <ComputeInstanceCard
                instance={localInstance}
                isActiveTarget={
                  Boolean(normalizedActiveUrl) && normalizeUrl(localInstance.url) === normalizedActiveUrl
                }
                localConfig={status?.localConfig}
                isBusy={isBusy}
                isJobRunning={isJobRunning}
                onSetActive={handleSetActive}
                onOpenUrl={(url) => void openUrl(url)}
                onStartLocal={() =>
                  void run("local-start", async () => {
                    const res = await workbenchApi.compute.startLocal();
                    patchLocalCache((prev) => ({
                      ...prev,
                      localManagedRunning: res.managed,
                      instances: prev.instances.some((i) => i.kind === "local")
                        ? prev.instances.map((i) => (i.kind === "local" ? res : i))
                        : [...prev.instances, res],
                      active: prev.active?.kind === "local" || !prev.active?.online ? res : prev.active,
                    }));
                    onNotify(res.online ? t("compute.localStarted", { url: res.url }) : t("compute.localRunning", { url: res.url }));
                    void onRefreshStatus();
                    void preflightQuery.refetch();
                  })
                }
                onStopLocal={() =>
                  void run("local-stop", async () => {
                    const res = await workbenchApi.compute.stopLocal();
                    if (res.stopped) {
                      patchLocalCache((prev) => ({
                        ...prev,
                        localManagedRunning: false,
                        instances: prev.instances.map((i) => (i.kind === "local" ? { ...i, online: false, managed: false } : i)),
                        active: prev.active?.kind === "local" ? { ...prev.active, online: false, managed: false } : prev.active,
                      }));
                    }
                    onNotify(t("compute.localStopped"));
                    void onRefreshStatus();
                    void preflightQuery.refetch();
                  })
                }
                onSyncLocal={() =>
                  void runAction("local-sync", async () => {
                    onStartJob(await workbenchApi.compute.syncLocal());
                  })
                }
                onNotify={(msg) => onNotify(msg)}
              />
            </div>
          </section>

          <Card className="px-4 py-1">
            <Disclosure
              defaultOpen={false}
              title={
                <span className="inline-flex items-center gap-2 font-semibold text-[var(--fg-primary)]">
                  <Server className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                  <span>{t("compute.utilitiesTitle")}</span>
                </span>
              }
              contentClassName="space-y-3 border-t border-[var(--border-hairline)] pt-3"
            >
              <div className="compute-utilities-row">
                <span className="text-xs text-[var(--fg-secondary)]">{t("compute.target.label")}</span>
                <SegmentedControl
                  size="sm"
                  kind="selection"
                  aria-label={t("compute.target.label")}
                  value={settings?.computeTarget ?? DEFAULT_COMPUTE.computeTarget}
                  onValueChange={(value) => void onUpdateSettings({ computeTarget: value })}
                  options={TARGET_OPTIONS.map((opt) => ({ value: opt.value, label: t(opt.labelKey) }))}
                />
              </div>

              <div className="compute-utilities-row">
                <div className="space-y-0.5">
                  <div className="text-xs text-[var(--fg-primary)]">{t("compute.baseModels")}</div>
                  <div className="text-[11px] text-[var(--fg-muted)]">{t("compute.fetchModelsTip")}</div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={isBusy || isJobRunning || !authOk}
                  onClick={() =>
                    void runAction("fetch-models", async () => {
                      onStartJob(await workbenchApi.compute.colabFetchModels({}));
                    })
                  }
                >
                  <Download className="h-3.5 w-3.5" />
                  {t("compute.fetchModels")}
                </Button>
              </div>

              <div className="compute-utilities-row">
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs text-[var(--fg-primary)]">{t("compute.webShortcutTitle")}</div>
                  <code className="block truncate tabular-mono text-[11px] text-[var(--geist-blue)]">{webUrl}</code>
                </div>
                <Button size="sm" variant="outline" onClick={() => void openUrl(webUrl)}>
                  <ExternalLink className="h-3.5 w-3.5" />
                  {t("compute.webShortcutOpen")}
                </Button>
              </div>

              <div className="compute-utilities-row">
                <span className="text-xs text-[var(--fg-secondary)]">{t("compute.googleAccount")}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => (authOk ? setConfirmLogout(true) : setAuthOpen(true))}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {authOk ? t("compute.switchAccount") : t("compute.login")}
                </Button>
              </div>
            </Disclosure>
          </Card>
        </div>
      </div>

      <ComputeCreateColabDialog
        open={createColabOpen}
        onOpenChange={setCreateColabOpen}
        stageCatalog={stageCatalog}
        initialGpu={gpuDefault}
        profile={effectiveProfile}
        stageInclude={dedupedStageInclude}
        stageDriveLoras={stageDriveLoras}
        isBusy={isBusy}
        onChangeProfile={(val) => {
          const next = val.trim() || "wai";
          setProfile(next);
          if (next === "none" && stageDriveLoras) {
            setStageDriveLoras(false);
            void onUpdateSettings({ defaultStageProfile: next, defaultStageDriveLoras: "off" });
          } else {
            void onUpdateSettings({ defaultStageProfile: next });
          }
        }}
        onChangeInclude={(next) => {
          setStageInclude(next);
          void onUpdateSettings({ defaultStageInclude: next.join(",") });
        }}
        onChangeDriveLoras={(enabled) => {
          setStageDriveLoras(enabled);
          void onUpdateSettings({ defaultStageDriveLoras: enabled ? "on" : "off" });
        }}
        onUpdateSettings={onUpdateSettings}
        onLaunch={(pickedGpu, session) =>
          void runAction("up", async () => {
            onStartJob(
              await workbenchApi.compute.colabUp({
                gpu: pickedGpu,
                session,
                stageProfile: effectiveProfile,
                stageInclude: dedupedStageInclude,
                stageDriveLoras: effectiveProfile === "all" ? true : stageDriveLoras,
              }),
            );
          })
        }
      />

      <GoogleAuthDialog
        open={authOpen}
        onOpenChange={setAuthOpen}
        onAuthenticated={() => {
          void preflightQuery.refetch();
          void onRefreshStatus();
        }}
        onNotify={onNotify}
      />

      <ConfirmDialog
        open={releaseTarget !== null}
        onOpenChange={(open) => !open && setReleaseTarget(null)}
        title={t("compute.confirmDownTitle")}
        description={t("compute.confirmDownDesc", { session: releaseTarget ?? "" })}
        confirmLabel={t("compute.confirmDownBtn")}
        onConfirm={() => {
          const target = releaseTarget;
          if (!target) return;
          void runAction("down", async () => {
            const res = await workbenchApi.compute.colabStop({ session: target });
            onNotify(
              res.stopped ? t("compute.downStopped", { sessions: target }) : t("compute.downNone"),
            );
          });
        }}
      />

      <ConfirmDialog
        open={confirmLogout}
        onOpenChange={setConfirmLogout}
        title={t("compute.confirmLogoutTitle")}
        description={t("compute.confirmLogoutDesc")}
        confirmLabel={t("compute.confirmLogoutBtn")}
        onConfirm={() =>
          void runAction("auth-logout", async () => {
            await workbenchApi.compute.colabAuthLogout();
            setAuthOpen(true);
          })
        }
      />
    </div>
  );
}
