import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Cpu,
  Layers,
  Loader2,
  PanelLeft,
  Settings,
  Sparkles,
  Terminal,
} from "lucide-react";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { hubQueries } from "@/api/hubQueries";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { addToVisionWorkspace, type VisionSource } from "@/api/vision";
import {
  type AppSpace,
  type HubTab,
  isJobActiveStatus,
  type JobSnapshot,
  type JobSummary,
  type VisionComputeMode,
} from "@/api/system";
import { AgentAccessPopover } from "@/components/AgentAccessPopover";
import type { PreferencesPageId } from "@/components/AppPreferencesDialog";
import { ErrorDetailDialog } from "@/components/ErrorDetailDialog";
import { NsfwShieldToggle } from "@/components/SafeImage";
import { StudioEnvironmentPopover } from "@/components/StudioEnvironmentPopover";
import type { TerminalTrayMode } from "@/components/TerminalTray";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { Button } from "@/components/ui/button";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { TooltipProvider } from "@/components/ui/tooltip";
import { type JobLogStore, useJobLastLine } from "@/hooks/jobLogStore";
import { useBackendRuntime } from "@/hooks/useBackendRuntime";
import { useJobPoller } from "@/hooks/useJobPoller";
import { useWorkspaceModule } from "@/hooks/useWorkspaceModule";
import { NsfwGuardProvider } from "@/hooks/useNsfwGuard";
import { TagTranslationDisplayProvider } from "@/hooks/useTagTranslations";
import { I18nProvider, useI18n } from "@/i18n";
import { applyAppearance } from "@/lib/appearance";
import { canOpenLocalPath, copyText, openLocalPath, readBrowserBootstrapToken } from "@/lib/platform";
import type { AppearanceSettings } from "@/lib/settings";
import { formatEta } from "@/lib/trainProgress";
import { cn } from "@/lib/utils";
import type { StudioInboundDraft } from "@/studio/contracts/document";
import "./App.css";

const loadStudioWorkspace = () => import("@/studio/components/StudioWorkspace");
const loadHubShell = () => import("@/views/HubShell");
const loadPreferences = () => import("@/components/AppPreferencesDialog");
const loadTerminal = () => import("@/components/TerminalTray");

function parseRoute(pathname: string): { space: AppSpace; hubTab: HubTab } {
  const clean = pathname.replace(/\/+$/, "") || "/studio";
  if (clean.startsWith("/hub")) {
    const seg = clean.slice(4).replace(/^\/+/, "");
    if (seg === "history" || seg === "lora" || seg === "compute" || seg === "vision") {
      return { space: "hub", hubTab: seg };
    }
    return { space: "hub", hubTab: "vision" };
  }
  return { space: "studio", hubTab: "vision" };
}

function buildRoutePath(space: AppSpace, hubTab: HubTab): string {
  return space === "studio" ? "/studio" : `/hub/${hubTab}`;
}

export function App({ initialAppearance }: { initialAppearance: AppearanceSettings }) {
  const [prefs, setPrefs] = useState(initialAppearance);
  const [queryClient] = useState(createWorkbenchQueryClient);

  useEffect(() => {
    readBrowserBootstrapToken();
    applyAppearance(prefs);
    if (prefs.appearance === "system") {
      const media = window.matchMedia("(prefers-color-scheme: dark)");
      const update = () => applyAppearance(prefs);
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
  }, [prefs]);

  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale={prefs.locale}>
        <TagTranslationDisplayProvider enabled={prefs.showTagTranslations !== "off"}>
          <TooltipProvider>
            <AppShell prefs={prefs} onPrefsChange={setPrefs} />
          </TooltipProvider>
        </TagTranslationDisplayProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}

function foldTerminalCr(raw: string): string {
  const parts = raw.split("\r").filter((part) => part.trim().length > 0);
  return (parts.at(-1) ?? raw).trim();
}

function FooterTerminalLine({
  store,
  activeJob,
  enabled,
}: {
  store: JobLogStore;
  activeJob: JobSnapshot | null;
  enabled: boolean;
}) {
  const { t } = useI18n();
  const line = useJobLastLine(store, enabled);
  if (!enabled) {
    return null;
  }
  if (activeJob && isJobActiveStatus(activeJob.status) && activeJob.progress?.kind === "trainingMetrics") {
    const m = activeJob.progress;
    const pct =
      m.totalSteps && m.totalSteps > 0 && m.step !== undefined
        ? `${Math.round((m.step / m.totalSteps) * 100)}%`
        : null;
    const parts = [
      m.epoch !== undefined ? `E${m.epoch}${m.totalEpochs ? `/${m.totalEpochs}` : ""}` : null,
      m.step !== undefined && m.totalSteps ? `${m.step}/${m.totalSteps}${pct ? ` (${pct})` : ""}` : null,
      m.loss !== undefined ? `loss ${m.loss.toFixed(4)}` : null,
      m.etaSeconds !== undefined ? t("status.eta", { eta: formatEta(m.etaSeconds) }) : null,
    ].filter(Boolean);
    if (parts.length > 0) {
      return <span className="app-status__terminal-line">{parts.join(" · ")}</span>;
    }
  }
  const clean = line ? foldTerminalCr(line) : "";
  return clean ? <span className="app-status__terminal-line">{clean}</span> : null;
}

function AppShell({
  prefs,
  onPrefsChange,
}: {
  prefs: AppearanceSettings;
  onPrefsChange: React.Dispatch<React.SetStateAction<AppearanceSettings>>;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const initialRoute = useMemo(
    () => parseRoute(typeof window !== "undefined" ? window.location.pathname : "/studio"),
    [],
  );

  const [space, setSpace] = useState<AppSpace>(initialRoute.space);
  const [hubTab, setHubTab] = useState<HubTab>(initialRoute.hubTab);
  const [studioVisited, setStudioVisited] = useState(() => initialRoute.space === "studio");
  const [hubVisited, setHubVisited] = useState(() => initialRoute.space === "hub");
  const StudioWorkspace = useWorkspaceModule(loadStudioWorkspace, studioVisited)?.StudioWorkspace;
  const HubShell = useWorkspaceModule(loadHubShell, hubVisited)?.HubShell;
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 960,
  );
  const [studioRailToggleTick, setStudioRailToggleTick] = useState(0);
  const [terminalMode, setTerminalMode] = useState<TerminalTrayMode>("closed");
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefsInitialPage, setPrefsInitialPage] = useState<PreferencesPageId>("appearance");
  const AppPreferencesDialog = useWorkspaceModule(loadPreferences, prefsOpen)?.AppPreferencesDialog;
  const TerminalTray = useWorkspaceModule(loadTerminal, terminalMode !== "closed")?.TerminalTray;
  const [inboundDraft, setInboundDraft] = useState<StudioInboundDraft | null>(null);
  const [inboundVisionSha, setInboundVisionSha] = useState<string | null>(null);
  const [sendingToVision, setSendingToVision] = useState(false);
  const sendingVisionRef = useRef(false);
  const [banner, setBanner] = useState<{
    id: number;
    msg: string;
    tone: "default" | "error";
    detail?: string;
  } | null>(null);
  const [bannerHovered, setBannerHovered] = useState(false);
  const [errorDetail, setErrorDetail] = useState<{ message: string; detail?: string } | null>(null);
  const [backendReady, setBackendReady] = useState(false);

  const bannerSeqRef = useRef(0);
  const refreshAfterJobRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!banner || bannerHovered || errorDetail !== null) {
      return;
    }
    const timeoutMs = banner.tone === "error" ? 12000 : 4200;
    const timer = window.setTimeout(() => setBanner(null), timeoutMs);
    return () => window.clearTimeout(timer);
  }, [banner, bannerHovered, errorDetail]);

  const notify = useCallback((msg: string, tone: "default" | "error" = "default", detail?: string) => {
    bannerSeqRef.current += 1;
    setBannerHovered(false);
    setBanner({ id: bannerSeqRef.current, msg, tone, ...(detail ? { detail } : {}) });
  }, []);

  const jobPoller = useJobPoller(() => {
    refreshAfterJobRef.current();
  });

  const handleStartJobRef = useRef<(job: JobSummary) => void>(() => undefined);

  const runtime = useBackendRuntime({
    space,
    hubTab,
    prefs,
    onPrefsChange,
    activeJobIdRef: jobPoller.activeJobIdRef,
    onDiscoverRunningJob: jobPoller.selectJobId,
    onStartJob: (job) => handleStartJobRef.current(job),
    onNotify: notify,
    messages: {
      modelsDone: t("env.modelsDone"),
      modelVerifyOk: (name) => t("env.modelVerifyOk", { name }),
      modelVerifyFailed: (name, status) => t("env.modelVerifyFailed", { name, status }),
      instanceSwitched: (name) => t("instance.switched", { name }),
      instanceOffline: t("instance.offline"),
    },
  });
  refreshAfterJobRef.current = () => {
    void runtime.refreshEnvironment();
    if (space === "hub" && hubTab === "compute") {
      void runtime.refreshCompute();
    } else {
      void queryClient.invalidateQueries({ queryKey: hubQueries.computeStatus().queryKey });
    }
  };

  useEffect(() => {
    if (runtime.backendOnline) {
      setBackendReady(true);
    }
  }, [runtime.backendOnline]);

  const navigateTo = useCallback(
    (nextSpace: AppSpace, nextHubTab: HubTab = hubTab) => {
      setSpace(nextSpace);
      setHubTab(nextHubTab);
      if (nextSpace === "studio") {
        setStudioVisited(true);
      } else {
        setHubVisited(true);
      }
      if (typeof window !== "undefined") {
        const targetPath = buildRoutePath(nextSpace, nextHubTab);
        if (window.location.pathname !== targetPath) {
          window.history.pushState({ space: nextSpace, hubTab: nextHubTab }, "", targetPath);
        }
      }
    },
    [hubTab],
  );

  const sendToVision = useCallback(async (source: VisionSource): Promise<boolean> => {
    if (sendingVisionRef.current) return false;
    sendingVisionRef.current = true;
    setSendingToVision(true);
    try {
      const asset = await addToVisionWorkspace(source);
      const queryKey = hubQueries.assets().queryKey;
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, (previous) => [
        asset,
        ...(previous ?? []).filter((item) => item.sha256 !== asset.sha256),
      ]);
      setInboundVisionSha(asset.sha256);
      navigateTo("hub", "vision");
      void queryClient.invalidateQueries({ queryKey });
      return true;
    } catch (error) {
      const notice = formatErrorNotice(error);
      notify(notice.message, "error", notice.detail);
      return false;
    } finally {
      sendingVisionRef.current = false;
      setSendingToVision(false);
    }
  }, [navigateTo, notify, queryClient]);

  const consumeVisionSelection = useCallback(() => setInboundVisionSha(null), []);

  useEffect(() => {
    const onPopState = () => {
      const parsed = parseRoute(window.location.pathname);
      setSpace(parsed.space);
      setHubTab(parsed.hubTab);
      if (parsed.space === "studio") {
        setStudioVisited(true);
      } else {
        setHubVisited(true);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) {
        return;
      }
      if (event.key === "1") {
        event.preventDefault();
        navigateTo("studio");
      } else if (event.key === "2") {
        event.preventDefault();
        navigateTo("hub", hubTab);
      } else if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        setTerminalMode((m) => (m === "closed" ? "floating" : "closed"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hubTab, navigateTo]);

  const handleStartJob = (job: JobSummary) => {
    jobPoller.attachJob(job);
    setTerminalMode((m) => (m === "closed" ? "floating" : m));
    void runtime.refreshJobsList();
  };
  handleStartJobRef.current = handleStartJob;

  const sendDraftToStudio = (draft: Omit<StudioInboundDraft, "id">) => {
    setInboundDraft({ ...draft, id: crypto.randomUUID() });
    navigateTo("studio");
  };

  const spaceOptions: SegmentedOption<AppSpace>[] = [
    { value: "studio", label: t("space.studio"), icon: <Sparkles className="h-3.5 w-3.5" /> },
    { value: "hub", label: t("space.hub"), icon: <Layers className="h-3.5 w-3.5" /> },
  ];

  const runningJobs = runtime.jobs.filter((j) => isJobActiveStatus(j.status)).length;

  return (
    <NsfwGuardProvider enabled={backendReady}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-app)] text-[var(--fg-primary)]">
        <header className="surface-glass app-toolbar">
          <div className="app-toolbar__navigation">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("shell.toggleSidebar")}
              onClick={() => {
                if (space === "hub") {
                  setSidebarOpen((v) => !v);
                } else {
                  setStudioRailToggleTick((v) => v + 1);
                }
              }}
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
            <SegmentedControl
              value={space}
              variant="glass"
              onValueChange={(next) => navigateTo(next, hubTab)}
              options={spaceOptions}
              aria-label={t("space.switchLabel")}
            />
            <NsfwShieldToggle />
          </div>

          <div className="app-toolbar__environment">
            <StudioEnvironmentPopover
              instancesState={runtime.instancesState}
              onSelectInstance={(url) => void runtime.handleSelectInstance(url)}
              onOpenCompute={() => navigateTo("hub", "compute")}
              online={runtime.backendOnline}
              systemInfo={runtime.systemInfo}
              models={runtime.models}
              downloadingModelId={runtime.downloadingModelId}
              verifyingModelId={runtime.verifyingModelId}
              onOpenDataDir={() => {
                if (canOpenLocalPath() && runtime.systemInfo?.dataDir) {
                  void openLocalPath(runtime.systemInfo.dataDir);
                }
              }}
              onChangeVisionCompute={(mode: VisionComputeMode) =>
                void runtime.handleUpdateSettings({ visionCompute: mode })
              }
              onDownloadModel={(id) => void runtime.handleDownloadModel(id)}
              onVerifyModel={(id) => void runtime.handleVerifyModel(id)}
              onOpen={() => void runtime.refreshEnvironment()}
              onRefresh={() => void runtime.refreshEnvironment(true)}
            />
            <AgentAccessPopover
              online={runtime.backendOnline}
              jobs={runtime.jobs}
              onOpenSettings={() => {
                setPrefsInitialPage("agent");
                setPrefsOpen(true);
              }}
              onNotify={notify}
            />
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("prefs.title")}
              onClick={() => {
                setPrefsInitialPage("appearance");
                setPrefsOpen(true);
              }}
            >
              <Settings className="h-3.5 w-3.5" />
            </Button>
          </div>
        </header>

        {banner ? (
          <div
            role={banner.tone === "error" ? "alert" : "status"}
            onMouseEnter={() => setBannerHovered(true)}
            onMouseLeave={() => setBannerHovered(false)}
            className={cn(
              "motion-view fixed top-14 right-4 z-50 flex max-w-md items-start gap-2.5 rounded-lg border px-3.5 py-2 text-xs shadow-lg backdrop-blur-md",
              banner.tone === "error"
                ? "border-[var(--geist-red)]/40 bg-[var(--bg-surface)]/95 text-[var(--geist-red)]"
                : "border-[var(--geist-blue)]/35 bg-[var(--bg-surface)]/95 text-[var(--fg-primary)]",
            )}
          >
            {banner.tone === "error" ? (
              <>
                <button
                  type="button"
                  onClick={() => setErrorDetail({ message: banner.msg, detail: banner.detail })}
                  className="min-w-0 flex-1 text-left line-clamp-3 break-words hover:underline cursor-pointer"
                  title={t("studio.errorDetailsHint")}
                >
                  {banner.msg}
                </button>
                <div className="flex shrink-0 items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    className="text-[11px] font-medium text-[var(--geist-blue)] hover:underline cursor-pointer"
                    onClick={() => setErrorDetail({ message: banner.msg, detail: banner.detail })}
                  >
                    {t("studio.viewDetails")}
                  </button>
                  <button
                    type="button"
                    className="text-[11px] text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                    onClick={() => setBanner(null)}
                  >
                    {t("common.close")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <span className="truncate">{banner.msg}</span>
                <button
                  type="button"
                  className="shrink-0 text-[11px] text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                  onClick={() => setBanner(null)}
                >
                  {t("common.close")}
                </button>
              </>
            )}
          </div>
        ) : null}

        {runtime.spawnError ? (
          <div className="m-6 flex items-center justify-between gap-3 rounded-xl border border-[var(--geist-red)]/40 bg-[var(--geist-red-soft)] p-4 text-xs text-[var(--geist-red)]">
            <div className="flex items-center gap-3 min-w-0">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span className="break-words">{runtime.spawnError}</span>
            </div>
            <Button size="sm" variant="secondary" onClick={runtime.retryBoot} className="shrink-0">
              {t("studio.retry")}
            </Button>
          </div>
        ) : !backendReady ? (
          <div className="flex flex-1 min-h-0 items-center justify-center gap-2 text-xs text-[var(--fg-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t("studio.startingBackend")}</span>
          </div>
        ) : (
          <div className="workspace-panels">
            {studioVisited ? (
              <div className="workspace-panel" hidden={space !== "studio"} inert={space !== "studio"}>
                {StudioWorkspace ? (
                  <StudioWorkspace
                    railToggleTick={studioRailToggleTick}
                    activeInstanceUrl={runtime.instancesState?.active?.online ? runtime.instancesState.active.url : ""}
                    inboundDraft={inboundDraft}
                    onConsumeInboundDraft={() => setInboundDraft(null)}
                    onSendToVision={sendToVision}
                    sendingToVision={sendingToVision}
                    onNotify={notify}
                  />
                ) : <WorkspaceLoading />}
              </div>
            ) : null}
            {hubVisited ? (
              <div className="workspace-panel" hidden={space !== "hub"} inert={space !== "hub"}>
                {HubShell ? <HubShell
                  hubTab={hubTab}
                  isVisible={space === "hub"}
                  sidebarOpen={sidebarOpen}
                  systemInfo={runtime.systemInfo}
                  computeStatus={runtime.computeStatus}
                  activeInstanceUrl={runtime.instancesState?.active?.online ? runtime.instancesState.active.url : ""}
                  onSelectInstance={(url) => void runtime.handleSelectInstance(url)}
                  inboundVisionSha={inboundVisionSha}
                  onConsumeVisionSelection={consumeVisionSelection}
                  onSendToVision={sendToVision}
                  sendingToVision={sendingToVision}
                  activeJob={jobPoller.missing ? null : jobPoller.activeJob}
                  onSelectTab={(tab) => navigateTo("hub", tab)}
                  onSendDraftToStudio={sendDraftToStudio}
                  onUpdateSettings={runtime.handleUpdateSettings}
                  onStartJob={handleStartJob}
                  onOpenConsole={() => setTerminalMode("floating")}
                  onRefreshAll={runtime.refreshCompute}
                  onNotify={notify}
                /> : <WorkspaceLoading />}
              </div>
            ) : null}
          </div>
        )}

        <footer className="app-status">
          <div className="app-status__runtime">
            <span className="app-status__indicator" data-online={runtime.backendOnline} aria-hidden="true" />
            <span className="app-status__connection">
              {runtime.backendOnline
                ? t("status.online")
                : runtime.connecting
                  ? t("status.connecting")
                  : t("status.offline")}
            </span>
            {runtime.instancesState?.active?.online ? (
              <span className="app-status__instance">
                <Cpu aria-hidden="true" />
                <span>{runtime.instancesState.active.name}</span>
              </span>
            ) : null}
          </div>

          <FooterTerminalLine
            store={jobPoller.logStore}
            activeJob={jobPoller.missing ? null : jobPoller.activeJob}
            enabled={terminalMode === "closed" && !jobPoller.missing}
          />
          <button
            type="button"
            className="app-status__terminal-button"
            aria-expanded={terminalMode !== "closed"}
            onClick={() => setTerminalMode((mode) => (mode === "closed" ? "floating" : "closed"))}
          >
            <Terminal aria-hidden="true" />
            <span>{runningJobs > 0 ? t("status.bgJobs", { count: runningJobs }) : t("terminal.title")}</span>
          </button>
        </footer>

        {TerminalTray && <TerminalTray
          mode={terminalMode}
          job={jobPoller.activeJob}
          logStore={jobPoller.logStore}
          reconnecting={jobPoller.reconnecting}
          missing={jobPoller.missing}
          jobs={runtime.jobs}
          onModeChange={setTerminalMode}
          onSelectJob={(id) => {
            jobPoller.selectJobId(id);
            setTerminalMode((m) => (m === "closed" ? "floating" : m));
          }}
          onCancel={(id) =>
            void workbenchApi.jobs
              .cancelJob(id)
              .then(() => runtime.refreshJobsList())
              .catch((e) => {
                const notice = formatErrorNotice(e);
                notify(notice.message, "error", notice.detail);
              })
          }
          onApprove={(id, approved, reason) =>
            workbenchApi.jobs
              .approveJob(id, reason ? { approved, reason } : { approved })
              .then((updated) => {
                jobPoller.attachJob(updated);
                notify(t(approved ? "terminal.jobApproved" : "terminal.jobRejected"));
                void runtime.refreshJobsList();
              })
              .catch((e) => {
                const notice = formatErrorNotice(e);
                notify(notice.message, "error", notice.detail);
              })
          }
          onCopy={(text) => {
            void copyText(text);
            notify(t("common.copied"));
          }}
          onSubmitInput={(id, text, promptId) =>
            workbenchApi.jobs
              .submitJobInput(id, { promptId: promptId ?? "", reply: text ?? "\n", cancelled: false })
              .then(() => undefined)
              .catch((e) => {
                const notice = formatErrorNotice(e);
                notify(notice.message, "error", notice.detail);
              })
          }
        />}

        {AppPreferencesDialog && <AppPreferencesDialog
          open={prefsOpen}
          onOpenChange={setPrefsOpen}
          prefs={prefs}
          initialPage={prefsInitialPage}
          onChangePrefs={runtime.handlePrefsPatch}
          onNotify={notify}
        />}

        <ErrorDetailDialog
          open={errorDetail !== null}
          onOpenChange={(open) => {
            if (!open) {
              setErrorDetail(null);
            }
          }}
          message={errorDetail?.message ?? ""}
          detail={errorDetail?.detail}
        />
      </div>
    </NsfwGuardProvider>
  );
}
