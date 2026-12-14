import { Component, useMemo, useState, type ReactNode } from "react";
import type { HostStatus, JobView, TokenView } from "@comfy-workbench/protocol";
import { Cpu, Eye, History, Layers, Settings, Sparkles, Terminal } from "lucide-react";
import { AgentAccessPopover, AgentMintTokenDialog, AgentProposalsDrawer } from "@/domains/agent";
import { ComputeWorkspaceView } from "@/domains/compute";
import { LoraWorkspaceView } from "@/domains/lora";
import { RunsWorkspaceView } from "@/domains/runs";
import { SettingsDialog } from "@/domains/settings";
import { StudioWorkspaceView } from "@/domains/studio";
import { VisionWorkspaceView } from "@/domains/vision";
import { useI18n } from "@/infra/i18n";
import { useWorkspaceNavigation, type WorkspaceTab } from "@/infra/navigation";
import { useOpQuery } from "@/infra/query";
import {
  Button, ErrorCard, InteractivePromptBanner, NsfwShieldToggle, SegmentedControl, TerminalDrawer, type SegmentedOption,
} from "@/ui";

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

export interface AppShellProps {
  readonly initialHostStatus: HostStatus;
}

export function AppShell({ initialHostStatus }: AppShellProps) {
  const { t } = useI18n();
  const { activeTab, setActiveTab } = useWorkspaceNavigation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [mintOpen, setMintOpen] = useState(false);
  const [editingToken, setEditingToken] = useState<TokenView | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<WorkspaceTab>>(() => new Set<WorkspaceTab>([activeTab]));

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

  const handleSelectTab = (next: WorkspaceTab) => {
    setActiveTab(next);
    setMountedTabs((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  };

  return (
    <div className="app-shell" data-testid="app-shell">
      <header className="app-toolbar surface-glass">
        <div className="app-toolbar__navigation">
          <span className="app-toolbar__brand">Comfy Workbench</span>
          <SegmentedControl size="sm" variant="glass" kind="tabs" aria-label="Workspaces" value={activeTab} onValueChange={handleSelectTab} options={tabOptions} />
        </div>
        <div className="app-toolbar__actions">
          <NsfwShieldToggle />
          <AgentAccessPopover
            openProposalsCount={hostStatus.openProposals}
            pendingLoginsCount={hostStatus.pendingLogins}
            onOpenProposals={() => setProposalsOpen(true)}
            onOpenMintDialog={(tok) => { setEditingToken(tok ?? null); setMintOpen(true); }}
          />
          <Button size="icon-sm" variant="ghost" aria-label={t("prefs.title")} title={t("prefs.title")} data-testid="open-settings-button" onClick={() => setSettingsOpen(true)}>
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
        {(["studio", "runs", "vision", "compute", "lora"] as const).map((tab) => {
          const isCurrent = activeTab === tab;
          if (!isCurrent && !mountedTabs.has(tab)) return null;
          return (
            <section key={tab} role="tabpanel" hidden={!isCurrent} data-workspace-panel={tab} data-testid={isCurrent ? `workspace-${tab}` : undefined} className="workspace-panel">
              <WorkspaceErrorBoundary workspace={tab}>
                {tab === "studio" ? <StudioWorkspaceView /> : tab === "runs" ? <RunsWorkspaceView /> : tab === "vision" ? <VisionWorkspaceView /> : tab === "compute" ? <ComputeWorkspaceView /> : <LoraWorkspaceView />}
              </WorkspaceErrorBoundary>
            </section>
          );
        })}
      </main>

      <TerminalDrawer open={terminalOpen} onOpenChange={setTerminalOpen} />

      <footer className="app-status">
        <div className="app-status__runtime">
          <span className="app-status__indicator" data-online={hostStatus.kind === "ready" ? "true" : "false"} />
          <span>{hostStatus.kind === "ready" ? t("status.online") : t("status.connecting")}</span>
          {hostStatus.activeTarget ? <span className="tabular-mono text-[var(--fg-secondary)]">· {hostStatus.activeTarget}</span> : null}
        </div>
        <div className="flex items-center gap-2">
          {runningCount > 0 ? <span className="tabular-mono text-[var(--geist-blue)]">{t("status.bgJobs", { count: runningCount })}</span> : null}
          <button type="button" data-testid="toggle-terminal-button" onClick={() => setTerminalOpen((v) => !v)} className="app-status__terminal-button">
            <Terminal className="h-3.5 w-3.5" /><span>{t("terminal.title")}</span>
          </button>
        </div>
      </footer>

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
      <AgentProposalsDrawer open={proposalsOpen} onOpenChange={setProposalsOpen} />
      <AgentMintTokenDialog open={mintOpen} onOpenChange={setMintOpen} editToken={editingToken} />
    </div>
  );
}
