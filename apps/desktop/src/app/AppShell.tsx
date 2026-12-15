import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { HostStatus, JobView, TokenView } from "@comfy-workbench/protocol";
import { Bot, Cpu, Layers, PanelLeft, Settings, Sparkles, Terminal } from "lucide-react";
import { StudioWorkspaceView } from "@/domains/studio";
import { useI18n } from "@/infra/i18n";
import {
  useWorkspaceNavigation,
  type AppSpace,
  type NotifyErrorMeta,
  type NotifyFn,
} from "@/infra/navigation";
import {
  DEFAULT_JOB_LIST_INPUT,
  selectActiveComputeInstance,
  syncHostUiTuning,
  useLiveJobOutputs,
  useOpQuery,
} from "@/infra/query";
import {
  Badge,
  Button,
  ErrorCard,
  ErrorDetailDialog,
  foldTerminalLine,
  formatEta,
  InteractivePromptBanner,
  NsfwShieldToggle,
  SegmentedControl,
  TerminalDrawer,
  cn,
  type SegmentedOption,
  type TerminalTrayMode,
} from "@/ui";
import { HubShell, preloadHubWorkspaces } from "./HubShell";
import { StudioEnvironmentPopover } from "./StudioEnvironmentPopover";

const LazySettingsDialog = lazy(() =>
  import("@/domains/settings").then((m) => ({ default: m.SettingsDialog })),
);
const LazyAgentAccessPopover = lazy(() =>
  import("@/domains/agent/AgentAccessPopover").then((m) => ({ default: m.AgentAccessPopover })),
);
const LazyAgentProposalsDrawer = lazy(() =>
  import("@/domains/agent/AgentProposalsDrawer").then((m) => ({
    default: m.AgentProposalsDrawer,
  })),
);
const LazyAgentMintTokenDialog = lazy(() =>
  import("@/domains/agent/AgentMintTokenDialog").then((m) => ({
    default: m.AgentMintTokenDialog,
  })),
);

const EMPTY_JOBS: readonly JobView[] = [];

class StudioErrorBoundary extends Component<
  { readonly children: ReactNode },
  { caughtError: unknown }
> {
  override state: { caughtError: unknown } = { caughtError: null };

  static getDerivedStateFromError(error: unknown) {
    return { caughtError: error };
  }

  override render(): ReactNode {
    if (this.state.caughtError) {
      return (
        <div className="p-6">
          <ErrorCard
            error={this.state.caughtError}
            onRetry={() => this.setState({ caughtError: null })}
          />
        </div>
      );
    }
    return this.props.children;
  }
}

interface ErrorDetailState extends NotifyErrorMeta {
  readonly message: string;
  readonly detail?: string;
}

interface BannerState extends ErrorDetailState {
  readonly id: number;
  readonly tone: "default" | "error";
}

interface ShellOverlayState {
  readonly settingsOpen: boolean;
  readonly settingsLoaded: boolean;
  readonly proposalsOpen: boolean;
  readonly proposalsLoaded: boolean;
  readonly mintOpen: boolean;
  readonly mintLoaded: boolean;
  readonly editingToken: TokenView | null;
}

const INITIAL_OVERLAY_STATE: ShellOverlayState = {
  settingsOpen: false,
  settingsLoaded: false,
  proposalsOpen: false,
  proposalsLoaded: false,
  mintOpen: false,
  mintLoaded: false,
  editingToken: null,
};

function isJobActive(job: JobView): boolean {
  return (
    job.status === "running" ||
    job.status === "queued" ||
    job.status === "waitingInput" ||
    job.status === "awaitingApproval"
  );
}

function FooterTerminalLine({
  activeJob,
  enabled,
}: {
  readonly activeJob: JobView | null;
  readonly enabled: boolean;
}) {
  const { t } = useI18n();
  const liveLines = useLiveJobOutputs(enabled ? activeJob?.id : null);

  if (!enabled || !activeJob) return null;

  const progress = activeJob.progress;
  if (
    isJobActive(activeJob) &&
    progress &&
    (progress.kind === "trainingMetrics" ||
      progress.epoch !== undefined ||
      progress.loss !== undefined)
  ) {
    const pct =
      progress.total > 0 ? `${Math.round((progress.step / progress.total) * 100)}%` : null;
    const etaText = formatEta(progress.etaSeconds);
    const parts = [
      progress.epoch !== undefined
        ? `E${progress.epoch}${progress.totalEpochs ? `/${progress.totalEpochs}` : ""}`
        : null,
      progress.total > 0 ? `${progress.step}/${progress.total}${pct ? ` (${pct})` : ""}` : null,
      progress.loss !== undefined ? `loss ${progress.loss.toFixed(4)}` : null,
      etaText ? t("status.eta", { eta: etaText }) : null,
    ].filter(Boolean);
    if (parts.length > 0) {
      return (
        <span className="app-status__terminal-line" data-testid="footer-terminal-line">
          {parts.join(" · ")}
        </span>
      );
    }
  }

  const rawLastLine = liveLines.at(-1)?.line ?? progress?.message ?? "";
  const clean = rawLastLine ? foldTerminalLine(rawLastLine).trim() : "";
  return clean ? (
    <span className="app-status__terminal-line" data-testid="footer-terminal-line">
      {clean}
    </span>
  ) : null;
}

export interface AppShellProps {
  readonly initialHostStatus: HostStatus;
}

export function AppShell({ initialHostStatus }: AppShellProps) {
  const { t } = useI18n();
  const {
    space,
    hubTab,
    setActiveTab,
    navigateTo,
    toggleStudioRail,
    setHubSidebarOpen,
    terminalOpenRequestTick,
    notify,
    registerNotifier,
  } = useWorkspaceNavigation();

  const [overlays, setOverlays] = useState<ShellOverlayState>(INITIAL_OVERLAY_STATE);
  const [terminalState, setTerminalState] = useState<{
    readonly mode: TerminalTrayMode;
    readonly lastOpenMode: "floating" | "docked";
    readonly seenTick: number;
  }>({
    mode: "closed",
    lastOpenMode: "floating",
    seenTick: terminalOpenRequestTick,
  });
  const [visitedSpaces, setVisitedSpaces] = useState<ReadonlySet<AppSpace>>(
    () => new Set<AppSpace>([space]),
  );
  const [notifyUi, setNotifyUi] = useState<{
    readonly banner: BannerState | null;
    readonly bannerHovered: boolean;
    readonly errorDetail: ErrorDetailState | null;
  }>({
    banner: null,
    bannerHovered: false,
    errorDetail: null,
  });

  const bannerSeqRef = useRef(0);

  if (!visitedSpaces.has(space)) {
    setVisitedSpaces((prev) => (prev.has(space) ? prev : new Set([...prev, space])));
  }

  if (terminalState.seenTick !== terminalOpenRequestTick) {
    setTerminalState((prev) => ({
      ...prev,
      seenTick: terminalOpenRequestTick,
      mode: prev.mode === "closed" ? prev.lastOpenMode : prev.mode,
    }));
  }

  const handleNotify = useCallback<NotifyFn>((message, tone = "default", detail, meta) => {
    bannerSeqRef.current += 1;
    setNotifyUi((prev) => ({
      ...prev,
      bannerHovered: false,
      banner: {
        id: bannerSeqRef.current,
        message,
        tone,
        ...(detail ? { detail } : {}),
        ...(meta?.code ? { code: meta.code } : {}),
        ...(meta?.traceId ? { traceId: meta.traceId } : {}),
        ...(meta?.retryable ? { retryable: true } : {}),
      },
    }));
  }, []);

  useEffect(() => {
    registerNotifier(handleNotify);
    return () => registerNotifier(null);
  }, [handleNotify, registerNotifier]);

  const { banner, bannerHovered, errorDetail } = notifyUi;

  useEffect(() => {
    if (!banner || bannerHovered || errorDetail !== null) return;
    const timer = window.setTimeout(
      () => setNotifyUi((prev) => ({ ...prev, banner: null })),
      banner.tone === "error" ? 12000 : 4200,
    );
    return () => window.clearTimeout(timer);
  }, [banner, bannerHovered, errorDetail]);

  const setTerminalMode = useCallback((next: TerminalTrayMode) => {
    setTerminalState((prev) => ({
      ...prev,
      mode: next,
      lastOpenMode: next === "closed" ? prev.lastOpenMode : next,
    }));
  }, []);

  const toggleTerminal = useCallback(() => {
    setTerminalState((prev) => ({
      ...prev,
      mode: prev.mode === "closed" ? prev.lastOpenMode : "closed",
    }));
  }, []);

  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) event.preventDefault();
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    const idleTimer = window.setTimeout(preloadHubWorkspaces, 300);
    return () => {
      window.removeEventListener("wheel", onWheel);
      window.clearTimeout(idleTimer);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (event.key === "1") {
        event.preventDefault();
        navigateTo("studio");
      } else if (event.key === "2") {
        event.preventDefault();
        navigateTo("hub", hubTab);
      } else if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        toggleTerminal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hubTab, navigateTo, toggleTerminal]);

  const statusQuery = useOpQuery("status");
  const jobsQuery = useOpQuery("job.list", DEFAULT_JOB_LIST_INPUT);
  const computeQuery = useOpQuery("compute.status");

  const hostStatus = statusQuery.data ?? initialHostStatus;
  const jobs = jobsQuery.data ?? EMPTY_JOBS;

  useEffect(() => {
    if (hostStatus.uiTuning) {
      syncHostUiTuning(hostStatus.uiTuning);
    }
  }, [hostStatus.uiTuning]);

  const activeComputeTarget = useMemo(() => {
    const inst = selectActiveComputeInstance(computeQuery.data, { requireOnline: true });
    return inst?.name || hostStatus.activeTarget || "";
  }, [computeQuery.data, hostStatus.activeTarget]);

  const promptOrApprovalJobs = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.status === "awaitingApproval" ||
          j.status === "waitingInput" ||
          Boolean(j.pendingPrompt),
      ),
    [jobs],
  );

  const runningCount = useMemo(
    () => jobs.filter(isJobActive).length || hostStatus.runningJobs,
    [hostStatus.runningJobs, jobs],
  );

  const activeFooterJob = useMemo(() => jobs.find(isJobActive) ?? jobs[0] ?? null, [jobs]);

  const spaceOptions = useMemo<readonly SegmentedOption<AppSpace>[]>(
    () => [
      { value: "studio", label: t("space.studio"), icon: <Sparkles className="h-3.5 w-3.5" /> },
      { value: "hub", label: t("space.hub"), icon: <Layers className="h-3.5 w-3.5" /> },
    ],
    [t],
  );

  const openSettings = useCallback(() => {
    setOverlays((prev) => ({ ...prev, settingsOpen: true, settingsLoaded: true }));
  }, []);

  const openBannerDetail = () => {
    if (!banner) return;
    setNotifyUi((prev) => ({
      ...prev,
      errorDetail: {
        message: banner.message,
        detail: banner.detail,
        code: banner.code,
        traceId: banner.traceId,
        retryable: banner.retryable,
      },
    }));
  };

  const attentionCount = hostStatus.openProposals + hostStatus.pendingLogins;
  const isOnline = hostStatus.kind === "ready";

  return (
    <div className="app-shell" data-testid="app-shell">
      <header className="surface-glass app-toolbar">
        <div className="app-toolbar__navigation">
          <Button
            size="icon-sm"
            variant="ghost"
            data-testid="toggle-sidebar-button"
            aria-label={t("shell.toggleSidebar")}
            title={t("shell.toggleSidebar")}
            onClick={() => (space === "hub" ? setHubSidebarOpen((v) => !v) : toggleStudioRail())}
          >
            <PanelLeft className="h-4 w-4" />
          </Button>
          <div onPointerEnter={preloadHubWorkspaces} onFocus={preloadHubWorkspaces}>
            <SegmentedControl
              variant="glass"
              kind="tabs"
              aria-label={t("space.switchLabel")}
              value={space}
              onValueChange={(next) => navigateTo(next, hubTab)}
              options={spaceOptions}
            />
          </div>
          <NsfwShieldToggle />
        </div>

        <div className="app-toolbar__environment app-toolbar__actions">
          <StudioEnvironmentPopover hostStatus={hostStatus} />
          <Suspense
            fallback={
              <Button size="sm" variant="outline" shape="pill" data-testid="agent-access-trigger">
                <Bot className="h-3.5 w-3.5" />
                <span>{t("agent.pillLabel")}</span>
                {attentionCount > 0 ? <Badge variant="amber">{attentionCount}</Badge> : null}
              </Button>
            }
          >
            <LazyAgentAccessPopover
              openProposalsCount={hostStatus.openProposals}
              pendingLoginsCount={hostStatus.pendingLogins}
              onOpenProposals={() =>
                setOverlays((prev) => ({ ...prev, proposalsOpen: true, proposalsLoaded: true }))
              }
              onOpenMintDialog={(tok) =>
                setOverlays((prev) => ({
                  ...prev,
                  editingToken: tok ?? null,
                  mintOpen: true,
                  mintLoaded: true,
                }))
              }
            />
          </Suspense>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("prefs.title")}
            title={t("prefs.title")}
            data-testid="open-settings-button"
            onClick={openSettings}
          >
            <Settings className="h-4 w-4" />
          </Button>
        </div>
      </header>

      {banner ? (
        <div
          role={banner.tone === "error" ? "alert" : "status"}
          data-testid="app-notify-banner"
          onMouseEnter={() => setNotifyUi((prev) => ({ ...prev, bannerHovered: true }))}
          onMouseLeave={() => setNotifyUi((prev) => ({ ...prev, bannerHovered: false }))}
          className={cn(
            "motion-view app-notify-banner",
            banner.tone === "error" && "app-notify-banner--error",
          )}
        >
          {banner.tone === "error" ? (
            <>
              <button
                type="button"
                onClick={openBannerDetail}
                title={t("error.detailsHint")}
                className="line-clamp-3 min-w-0 flex-1 cursor-pointer text-left break-words hover:underline"
              >
                {banner.message}
              </button>
              <div className="flex shrink-0 items-center gap-2 pt-0.5">
                <button
                  type="button"
                  data-testid="banner-view-details"
                  onClick={openBannerDetail}
                  className="cursor-pointer text-[11px] font-medium text-[var(--geist-blue)] hover:underline"
                >
                  {t("error.viewDetails")}
                </button>
                <button
                  type="button"
                  onClick={() => setNotifyUi((prev) => ({ ...prev, banner: null }))}
                  className="cursor-pointer text-[11px] text-[var(--fg-muted)] hover:text-[var(--fg-primary)]"
                >
                  {t("common.close")}
                </button>
              </div>
            </>
          ) : (
            <>
              <span className="truncate">{banner.message}</span>
              <button
                type="button"
                onClick={() => setNotifyUi((prev) => ({ ...prev, banner: null }))}
                className="shrink-0 cursor-pointer text-[11px] text-[var(--fg-muted)] hover:text-[var(--fg-primary)]"
              >
                {t("common.close")}
              </button>
            </>
          )}
        </div>
      ) : null}

      {promptOrApprovalJobs.length > 0 ? (
        <div className="app-banners" data-testid="global-job-banners">
          {promptOrApprovalJobs.map((job) => (
            <InteractivePromptBanner key={job.id} job={job} />
          ))}
        </div>
      ) : null}

      <main className="workspace-panels">
        {visitedSpaces.has("studio") ? (
          <section
            role="tabpanel"
            hidden={space !== "studio"}
            data-space-panel="studio"
            data-workspace-panel="studio"
            data-testid={space === "studio" ? "workspace-studio" : undefined}
            className="workspace-panel"
          >
            <StudioErrorBoundary>
              <StudioWorkspaceView onOpenSettings={openSettings} onNavigateTab={setActiveTab} />
            </StudioErrorBoundary>
          </section>
        ) : null}

        {visitedSpaces.has("hub") ? (
          <section
            role="tabpanel"
            hidden={space !== "hub"}
            data-space-panel="hub"
            data-testid={space === "hub" ? "workspace-hub" : undefined}
            className="workspace-panel"
          >
            <HubShell isVisible={space === "hub"} />
          </section>
        ) : null}
      </main>

      <TerminalDrawer
        mode={terminalState.mode}
        onModeChange={setTerminalMode}
        jobs={jobs}
        onNotify={(msg, tone) => notify(msg, tone)}
      />

      <footer className="app-status">
        <div className="app-status__runtime">
          <span
            className="app-status__indicator"
            data-online={isOnline ? "true" : "false"}
            aria-hidden="true"
          />
          <span className="app-status__connection">
            {t(isOnline ? "status.online" : "status.connecting")}
          </span>
          {activeComputeTarget ? (
            <span className="app-status__instance" data-testid="footer-active-target">
              <Cpu aria-hidden="true" />
              <span>{activeComputeTarget}</span>
            </span>
          ) : null}
        </div>

        <FooterTerminalLine activeJob={activeFooterJob} enabled={terminalState.mode === "closed"} />

        <button
          type="button"
          data-testid="toggle-terminal-button"
          aria-expanded={terminalState.mode !== "closed"}
          onClick={toggleTerminal}
          className="app-status__terminal-button"
        >
          <Terminal aria-hidden="true" />
          <span>
            {runningCount > 0 ? t("status.bgJobs", { count: runningCount }) : t("terminal.title")}
          </span>
        </button>
      </footer>

      {overlays.settingsLoaded ? (
        <Suspense fallback={null}>
          <LazySettingsDialog
            open={overlays.settingsOpen}
            onOpenChange={(open) => setOverlays((prev) => ({ ...prev, settingsOpen: open }))}
          />
        </Suspense>
      ) : null}

      {overlays.proposalsLoaded ? (
        <Suspense fallback={null}>
          <LazyAgentProposalsDrawer
            open={overlays.proposalsOpen}
            onOpenChange={(open) => setOverlays((prev) => ({ ...prev, proposalsOpen: open }))}
          />
        </Suspense>
      ) : null}

      {overlays.mintLoaded ? (
        <Suspense fallback={null}>
          <LazyAgentMintTokenDialog
            open={overlays.mintOpen}
            onOpenChange={(open) => setOverlays((prev) => ({ ...prev, mintOpen: open }))}
            editToken={overlays.editingToken}
          />
        </Suspense>
      ) : null}

      <ErrorDetailDialog
        open={errorDetail !== null}
        onOpenChange={(open) => !open && setNotifyUi((prev) => ({ ...prev, errorDetail: null }))}
        message={errorDetail?.message ?? ""}
        code={errorDetail?.code}
        traceId={errorDetail?.traceId}
        retryable={errorDetail?.retryable}
        detail={errorDetail?.detail}
      />
    </div>
  );
}
