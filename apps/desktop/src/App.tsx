import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Cpu,
  Layers,
  Loader2,
  PanelLeft,
  SlidersHorizontal,
  Sparkles,
  Terminal,
} from "lucide-react";
import { formatErrorNotice } from "@/api/http";
import {
  type AppSpace,
  type HubTab,
  type JobSnapshot,
  type VisionComputeMode,
  systemApi,
} from "@/api/system";
import { AppPreferencesDialog } from "@/components/AppPreferencesDialog";
import { ErrorDetailDialog } from "@/components/ErrorDetailDialog";
import { InstancePickerPopover } from "@/components/InstancePickerPopover";
import { NsfwShieldToggle } from "@/components/SafeImage";
import { StudioEnvironmentPopover } from "@/components/StudioEnvironmentPopover";
import { TerminalTray, type TerminalTrayMode } from "@/components/TerminalTray";
import { Button } from "@/components/ui/button";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useBackendRuntime } from "@/hooks/useBackendRuntime";
import { useJobPoller } from "@/hooks/useJobPoller";
import { NsfwGuardProvider } from "@/hooks/useNsfwGuard";
import { TagTranslationDisplayProvider } from "@/hooks/useTagTranslations";
import { I18nProvider, useI18n } from "@/i18n";
import {
  type AppearanceSettings,
  applyAppearance,
  loadCachedAppearance,
} from "@/lib/appearance";
import { canOpenLocalPath, copyText, openLocalPath, readBrowserBootstrapToken } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { StudioWorkspace } from "@/studio/components/StudioWorkspace";
import type { StudioInboundDraft } from "@/studio/contracts/document";
import { HubShell } from "@/views/HubShell";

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

export function App() {
  const [prefs, setPrefs] = useState<AppearanceSettings>(() => loadCachedAppearance());

  useEffect(() => {
    readBrowserBootstrapToken();
    applyAppearance(prefs);
  }, [prefs]);

  return (
    <I18nProvider locale={prefs.locale}>
      <TagTranslationDisplayProvider enabled={prefs.showTagTranslations !== "off"}>
        <TooltipProvider>
          <AppShell prefs={prefs} onPrefsChange={setPrefs} />
        </TooltipProvider>
      </TagTranslationDisplayProvider>
    </I18nProvider>
  );
}

function AppShell({
  prefs,
  onPrefsChange,
}: {
  prefs: AppearanceSettings;
  onPrefsChange: React.Dispatch<React.SetStateAction<AppearanceSettings>>;
}) {
  const { t } = useI18n();
  const initialRoute = useMemo(
    () => parseRoute(typeof window !== "undefined" ? window.location.pathname : "/studio"),
    [],
  );

  const [space, setSpace] = useState<AppSpace>(initialRoute.space);
  const [hubTab, setHubTab] = useState<HubTab>(initialRoute.hubTab);
  const [hubVisited, setHubVisited] = useState(() => initialRoute.space === "hub");
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 960,
  );
  const [studioRailToggleTick, setStudioRailToggleTick] = useState(0);
  const [terminalMode, setTerminalMode] = useState<TerminalTrayMode>("closed");
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [inboundDraft, setInboundDraft] = useState<StudioInboundDraft | null>(null);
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
  const refreshAllRef = useRef<() => Promise<void>>(() => Promise.resolve());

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
    void refreshAllRef.current();
  });

  const runtime = useBackendRuntime({
    space,
    prefs,
    onPrefsChange,
    activeJobIdRef: jobPoller.activeJobIdRef,
    onDiscoverRunningJob: jobPoller.selectJobId,
    onNotify: notify,
    messages: {
      modelsDone: t("env.modelsDone"),
      instanceSwitched: (name) => t("instance.switched", { name }),
      instanceOffline: t("instance.offline"),
    },
  });
  refreshAllRef.current = runtime.refreshAll;

  useEffect(() => {
    if (runtime.backendOnline) {
      setBackendReady(true);
    }
  }, [runtime.backendOnline]);

  const navigateTo = useCallback(
    (nextSpace: AppSpace, nextHubTab: HubTab = hubTab) => {
      setSpace(nextSpace);
      setHubTab(nextHubTab);
      if (nextSpace === "hub") {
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

  useEffect(() => {
    const onPopState = () => {
      const parsed = parseRoute(window.location.pathname);
      setSpace(parsed.space);
      setHubTab(parsed.hubTab);
      if (parsed.space === "hub") {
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

  const handleStartJob = (job: JobSnapshot) => {
    jobPoller.attachJob(job);
    setTerminalMode((m) => (m === "closed" ? "floating" : m));
    runtime.refreshJobsList();
  };

  const sendDraftToStudio = (draft: Omit<StudioInboundDraft, "id">) => {
    setInboundDraft({ ...draft, id: crypto.randomUUID() });
    navigateTo("studio");
  };

  const spaceOptions: SegmentedOption<AppSpace>[] = [
    { value: "studio", label: t("space.studio"), icon: <Sparkles className="h-3.5 w-3.5" /> },
    { value: "hub", label: t("space.hub"), icon: <Layers className="h-3.5 w-3.5" /> },
  ];

  const runningJobs = runtime.jobs.filter((j) => j.status === "running").length;

  return (
    <NsfwGuardProvider>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-app)] text-[var(--fg-primary)]">
        <header className="surface-glass sticky top-0 z-30 flex min-h-[44px] shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1">
          <div className="flex items-center gap-2 min-w-0">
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
            <span className="text-xs font-semibold tracking-tight text-[var(--fg-primary)] truncate">
              {t("app.name")}
            </span>
          </div>

          <SegmentedControl
            value={space}
            onValueChange={(next) => navigateTo(next, hubTab)}
            options={spaceOptions}
            aria-label={t("space.switchLabel")}
          />

          <div className="flex items-center gap-1.5 min-w-0">
            <InstancePickerPopover
              instancesState={runtime.instancesState}
              onRefresh={() => void runtime.refreshInstances(true)}
              onSelectInstance={(url) => void runtime.handleSelectInstance(url)}
              onOpenCompute={() => navigateTo("hub", "compute")}
            />
            <div className="hidden md:block w-36">
              <StudioEnvironmentPopover
                online={runtime.backendOnline}
                systemInfo={runtime.systemInfo}
                models={runtime.models}
                jobs={runtime.jobs}
                downloadingModelId={runtime.downloadingModelId}
                onOpenDataDir={() => {
                  if (canOpenLocalPath() && runtime.systemInfo?.dataDir) {
                    void openLocalPath(runtime.systemInfo.dataDir);
                  }
                }}
                onChangeVisionCompute={(mode: VisionComputeMode) =>
                  void runtime.handleUpdateSettings({ visionCompute: mode })
                }
                onDownloadModel={(id) => void runtime.handleDownloadModel(id)}
                onRefresh={() => void runtime.refreshAll()}
              />
            </div>
            <NsfwShieldToggle />
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("status.prefsButton")}
              onClick={() => setPrefsOpen(true)}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </Button>
          </div>
        </header>

        {banner ? (
          <div
            role={banner.tone === "error" ? "alert" : "status"}
            onMouseEnter={() => setBannerHovered(true)}
            onMouseLeave={() => setBannerHovered(false)}
            className={cn(
              "fixed bottom-10 right-4 z-50 flex max-w-md items-start gap-2.5 rounded-lg border px-3.5 py-2 text-xs shadow-lg backdrop-blur-md",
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
                  title="点击查看完整错误详情"
                >
                  {banner.msg}
                </button>
                <div className="flex shrink-0 items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    className="text-[11px] font-medium text-[var(--geist-blue)] hover:underline cursor-pointer"
                    onClick={() => setErrorDetail({ message: banner.msg, detail: banner.detail })}
                  >
                    查看详情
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
          <div className="m-6 flex items-center gap-3 rounded-xl border border-[var(--geist-red)]/40 bg-[var(--geist-red-soft)] p-4 text-xs text-[var(--geist-red)]">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{runtime.spawnError}</span>
          </div>
        ) : !backendReady ? (
          <div className="flex flex-1 min-h-0 items-center justify-center gap-2 text-xs text-[var(--fg-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在启动本地服务…</span>
          </div>
        ) : (
          <>
            <div className={cn("flex flex-1 flex-col min-h-0 overflow-hidden", space !== "studio" && "hidden")}>
              <StudioWorkspace
                railToggleTick={studioRailToggleTick}
                activeInstanceUrl={runtime.instancesState?.active.online ? runtime.instancesState.active.url : ""}
                inboundDraft={inboundDraft}
                onConsumeInboundDraft={() => setInboundDraft(null)}
                onNotify={notify}
              />
            </div>
            {hubVisited ? (
              <div className={cn("flex flex-1 flex-col min-h-0 overflow-hidden", space !== "hub" && "hidden")}>
                <HubShell
                  hubTab={hubTab}
                  isVisible={space === "hub"}
                  sidebarOpen={sidebarOpen}
                  backendOnline={runtime.backendOnline}
                  systemInfo={runtime.systemInfo}
                  computeStatus={runtime.computeStatus}
                  models={runtime.models}
                  jobs={runtime.jobs}
                  activeJob={jobPoller.activeJob}
                  downloadingModelId={runtime.downloadingModelId}
                  onSelectTab={(tab) => navigateTo("hub", tab)}
                  onSendDraftToStudio={sendDraftToStudio}
                  onUpdateSettings={runtime.handleUpdateSettings}
                  onDownloadModel={(id) => void runtime.handleDownloadModel(id)}
                  onStartJob={handleStartJob}
                  onOpenConsole={() => setTerminalMode("floating")}
                  onRefreshAll={runtime.refreshAll}
                  onNotify={notify}
                />
              </div>
            ) : null}
          </>
        )}

        <footer className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 text-[11px] text-[var(--fg-muted)]">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={cn(
                "h-2 w-2 shrink-0 rounded-full",
                runtime.backendOnline ? "bg-[var(--geist-green)]" : "bg-[var(--geist-amber)]",
              )}
            />
            <span className="truncate">
              {runtime.backendOnline
                ? t("status.online")
                : runtime.connecting
                  ? t("status.connecting")
                  : t("status.offline")}
            </span>
            {runtime.instancesState?.active.online ? (
              <span className="hidden sm:inline-flex items-center gap-1 text-[var(--fg-secondary)] tabular-mono truncate">
                <Cpu className="h-3 w-3" />
                {runtime.instancesState.active.name}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden lg:inline text-[10px] text-[var(--fg-quaternary)] tabular-mono">
              Ctrl+1 Studio · Ctrl+2 Hub · Ctrl+K {t("terminal.title")}
            </span>
            <button
              type="button"
              onClick={() => setTerminalMode((m) => (m === "closed" ? "floating" : "closed"))}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer tabular-mono"
            >
              <Terminal className="h-3 w-3" />
              <span>{runningJobs > 0 ? t("status.bgJobs", { count: runningJobs }) : t("terminal.title")}</span>
            </button>
          </div>
        </footer>

        <TerminalTray
          mode={terminalMode}
          job={jobPoller.activeJob}
          jobs={runtime.jobs}
          onModeChange={setTerminalMode}
          onSelectJob={(id) => {
            jobPoller.selectJobId(id);
            setTerminalMode((m) => (m === "closed" ? "floating" : m));
          }}
          onCancel={(id) =>
            void systemApi
              .cancelJob(id)
              .then(() => runtime.refreshAll())
              .catch((e) => {
                const notice = formatErrorNotice(e);
                notify(notice.message, "error", notice.detail);
              })
          }
          onCopy={(text) => {
            void copyText(text);
            notify(t("common.copied"));
          }}
          onSubmitInput={(id, text) =>
            void systemApi.sendJobInput(id, text).catch((e) => {
              const notice = formatErrorNotice(e);
              notify(notice.message, "error", notice.detail);
            })
          }
        />

        <AppPreferencesDialog
          open={prefsOpen}
          onOpenChange={setPrefsOpen}
          prefs={prefs}
          onChangePrefs={runtime.handlePrefsPatch}
        />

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
