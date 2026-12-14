import { Component, Suspense, lazy, useCallback, useMemo, useState, type ReactNode } from "react";
import type { HostStatus, JobView, TokenView } from "@comfy-workbench/protocol";
import { Bot, Cpu, Eye, History, Layers, Loader2, Settings, Sparkles, Terminal } from "lucide-react";
import { StudioWorkspaceView } from "@/domains/studio";
import { useI18n } from "@/infra/i18n";
import { WORKSPACE_TABS, useWorkspaceNavigation, type WorkspaceTab } from "@/infra/navigation";
import { useOpQuery } from "@/infra/query";
import {
  Badge, Button, ErrorCard, InteractivePromptBanner, NsfwShieldToggle, SegmentedControl, TerminalDrawer,
  type SegmentedOption,
} from "@/ui";

const LazyRunsWorkspaceView = lazy(() =>
  import("@/domains/runs").then((m) => ({ default: m.RunsWorkspaceView })),
);
const LazyVisionWorkspaceView = lazy(() =>
  import("@/domains/vision").then((m) => ({ default: m.VisionWorkspaceView })),
);
const LazyComputeWorkspaceView = lazy(() =>
  import("@/domains/compute").then((m) => ({ default: m.ComputeWorkspaceView })),
);
const LazyLoraWorkspaceView = lazy(() =>
  import("@/domains/lora").then((m) => ({ default: m.LoraWorkspaceView })),
);
const LazySettingsDialog = lazy(() =>
  import("@/domains/settings").then((m) => ({ default: m.SettingsDialog })),
);
const LazyAgentAccessPopover = lazy(() =>
  import("@/domains/agent/AgentAccessPopover").then((m) => ({ default: m.AgentAccessPopover })),
);
const LazyAgentProposalsDrawer = lazy(() =>
  import("@/domains/agent/AgentProposalsDrawer").then((m) => ({ default: m.AgentProposalsDrawer })),
);
const LazyAgentMintTokenDialog = lazy(() =>
  import("@/domains/agent/AgentMintTokenDialog").then((m) => ({ default: m.AgentMintTokenDialog })),
);

const EMPTY_JOBS: readonly JobView[] = [];

class WorkspaceErrorBoundary extends Component<{ workspace: WorkspaceTab; children: ReactNode }, { caughtError: unknown }> {
  override state: { caughtError: unknown } = { caughtError: null };
  static getDerivedStateFromError(error: unknown) { return { caughtError: error }; }
  override render(): ReactNode {
    if (this.state.caughtError) {
      return <div className="p-6"><ErrorCard error={this.state.caughtError} onRetry={() => this.setState({ caughtError: null })} /></div>;
    }
    return this.props.children;
  }
}

function WorkspaceSuspenseFallback({ workspace }: { readonly workspace: WorkspaceTab }) {
  return (
    <div
      data-testid={`workspace-loading-${workspace}`}
      className="flex h-full min-h-[240px] w-full items-center justify-center gap-2 text-xs text-[var(--fg-muted)]"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
    </div>
  );
}

interface ShellOverlayState {
  readonly settingsOpen: boolean;
  readonly settingsLoaded: boolean;
  readonly proposalsOpen: boolean;
  readonly proposalsLoaded: boolean;
  readonly mintOpen: boolean;
  readonly mintLoaded: boolean;
  readonly editingToken: TokenView | null;
  readonly terminalOpen: boolean;
}

const INITIAL_OVERLAY_STATE: ShellOverlayState = {
  settingsOpen: false,
  settingsLoaded: false,
  proposalsOpen: false,
  proposalsLoaded: false,
  mintOpen: false,
  mintLoaded: false,
  editingToken: null,
  terminalOpen: false,
};

export interface AppShellProps {
  readonly initialHostStatus: HostStatus;
}

export function AppShell({ initialHostStatus }: AppShellProps) {
  const { t } = useI18n();
  const { activeTab, setActiveTab } = useWorkspaceNavigation();
  const [overlays, setOverlays] = useState<ShellOverlayState>(INITIAL_OVERLAY_STATE);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<WorkspaceTab>>(
    () => new Set<WorkspaceTab>([activeTab]),
  );

  if (!visitedTabs.has(activeTab)) {
    setVisitedTabs((prev) => (prev.has(activeTab) ? prev : new Set([...prev, activeTab])));
  }

  const statusQuery = useOpQuery("status");
  const jobsQuery = useOpQuery("job.list", { limit: 25 });
  const hostStatus = statusQuery.data ?? initialHostStatus;
  const jobs = jobsQuery.data ?? EMPTY_JOBS;

  const promptOrApprovalJobs = useMemo(
    () => jobs.filter((j) => j.status === "awaitingApproval" || j.status === "waitingInput" || Boolean(j.pendingPrompt)),
    [jobs],
  );
  const runningCount = useMemo(
    () => jobs.filter((j) => j.status === "running" || j.status === "queued" || j.status === "waitingInput" || j.status === "awaitingApproval").length || hostStatus.runningJobs,
    [hostStatus.runningJobs, jobs],
  );

  const tabOptions = useMemo<readonly SegmentedOption<WorkspaceTab>[]>(
    () => [
      { value: "studio", label: t("tab.studio"), icon: <Sparkles className="h-3.5 w-3.5" /> },
      { value: "runs", label: t("tab.runs"), icon: <History className="h-3.5 w-3.5" /> },
      { value: "vision", label: t("tab.vision"), icon: <Eye className="h-3.5 w-3.5" /> },
      { value: "compute", label: t("tab.compute"), icon: <Cpu className="h-3.5 w-3.5" /> },
      { value: "lora", label: t("tab.lora"), icon: <Layers className="h-3.5 w-3.5" /> },
    ],
    [t],
  );

  const handleSelectTab = useCallback((next: WorkspaceTab) => {
    setActiveTab(next);
    setVisitedTabs((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  }, [setActiveTab]);

  const openSettings = useCallback(() => {
    setOverlays((prev) => ({ ...prev, settingsOpen: true, settingsLoaded: true }));
  }, []);

  const attentionCount = hostStatus.openProposals + hostStatus.pendingLogins;

  return (
    <div className="app-shell" data-testid="app-shell">
      <header className="app-toolbar surface-glass">
        <div className="app-toolbar__navigation">
          <span className="app-toolbar__brand">
            <img src="/app-icon.svg" alt="" className="h-5 w-5 rounded-[5px]" />
            <span>Comfy Workbench</span>
          </span>
          <SegmentedControl size="sm" variant="glass" kind="tabs" aria-label="Workspaces" value={activeTab} onValueChange={handleSelectTab} options={tabOptions} />
        </div>
        <div className="app-toolbar__actions">
          <NsfwShieldToggle />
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
              onOpenProposals={() => setOverlays((prev) => ({ ...prev, proposalsOpen: true, proposalsLoaded: true }))}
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
          <Button size="icon-sm" variant="ghost" aria-label={t("prefs.title")} title={t("prefs.title")} data-testid="open-settings-button" onClick={openSettings}>
            <Settings className="h-4 w-4" />
          </Button>
        </div>
      </header>

      {promptOrApprovalJobs.length > 0 ? (
        <div className="app-banners" data-testid="global-job-banners">
          {promptOrApprovalJobs.map((job) => <InteractivePromptBanner key={job.id} job={job} />)}
        </div>
      ) : null}

      <main className="workspace-panels">
        {WORKSPACE_TABS.map((tab) => {
          const isCurrent = activeTab === tab;
          if (!isCurrent && !visitedTabs.has(tab)) return null;
          return (
            <section
              key={tab}
              role="tabpanel"
              hidden={!isCurrent}
              data-workspace-panel={tab}
              data-testid={isCurrent ? `workspace-${tab}` : undefined}
              className="workspace-panel"
            >
              <WorkspaceErrorBoundary workspace={tab}>
                {tab === "studio" ? (
                  <StudioWorkspaceView onOpenSettings={openSettings} onNavigateTab={handleSelectTab} />
                ) : (
                  <Suspense fallback={<WorkspaceSuspenseFallback workspace={tab} />}>
                    {tab === "runs" ? (
                      <LazyRunsWorkspaceView />
                    ) : tab === "vision" ? (
                      <LazyVisionWorkspaceView />
                    ) : tab === "compute" ? (
                      <LazyComputeWorkspaceView />
                    ) : (
                      <LazyLoraWorkspaceView />
                    )}
                  </Suspense>
                )}
              </WorkspaceErrorBoundary>
            </section>
          );
        })}
      </main>

      <TerminalDrawer
        open={overlays.terminalOpen}
        onOpenChange={(open) => setOverlays((prev) => ({ ...prev, terminalOpen: open }))}
      />

      <footer className="app-status">
        <div className="app-status__runtime">
          <span className="app-status__indicator" data-online={hostStatus.kind === "ready" ? "true" : "false"} />
          <span>{hostStatus.kind === "ready" ? t("status.online") : t("status.connecting")}</span>
          {hostStatus.activeTarget ? <span className="tabular-mono text-[var(--fg-secondary)]">· {hostStatus.activeTarget}</span> : null}
        </div>
        <div className="flex items-center gap-2">
          {runningCount > 0 ? <span className="tabular-mono text-[var(--geist-blue)]">{t("status.bgJobs", { count: runningCount })}</span> : null}
          <button
            type="button"
            data-testid="toggle-terminal-button"
            onClick={() => setOverlays((prev) => ({ ...prev, terminalOpen: !prev.terminalOpen }))}
            className="app-status__terminal-button"
          >
            <Terminal className="h-3.5 w-3.5" /><span>{t("terminal.title")}</span>
          </button>
        </div>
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
    </div>
  );
}
