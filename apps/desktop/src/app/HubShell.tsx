import { Component, Suspense, lazy, useCallback, useState, type ReactNode } from "react";
import { Cloud, Eye, History, Loader2, Sparkles } from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { useWorkspaceNavigation, type HubTab } from "@/infra/navigation";
import { ErrorCard, Sidebar } from "@/ui";

const loadVision = () =>
  import("@/domains/vision").then((m) => ({ default: m.VisionWorkspaceView }));
const loadRuns = () => import("@/domains/runs").then((m) => ({ default: m.RunsWorkspaceView }));
const loadLora = () => import("@/domains/lora").then((m) => ({ default: m.LoraWorkspaceView }));
const loadCompute = () =>
  import("@/domains/compute").then((m) => ({ default: m.ComputeWorkspaceView }));

const HUB_LOADERS: Record<HubTab, () => Promise<unknown>> = {
  vision: loadVision,
  runs: loadRuns,
  lora: loadLora,
  compute: loadCompute,
};

let hubPreloaded = false;
export function preloadHubWorkspaces(): void {
  if (hubPreloaded) return;
  hubPreloaded = true;
  void Promise.all([loadVision(), loadRuns(), loadLora(), loadCompute()]);
}

const LazyVisionWorkspaceView = lazy(loadVision);
const LazyRunsWorkspaceView = lazy(loadRuns);
const LazyLoraWorkspaceView = lazy(loadLora);
const LazyComputeWorkspaceView = lazy(loadCompute);

const HUB_ITEMS: ReadonlyArray<{
  readonly id: HubTab;
  readonly labelKey: MessageKey;
  readonly icon: typeof Eye;
}> = [
  { id: "vision", labelKey: "nav.vision", icon: Eye },
  { id: "runs", labelKey: "nav.history", icon: History },
  { id: "lora", labelKey: "nav.lora", icon: Sparkles },
  { id: "compute", labelKey: "nav.compute", icon: Cloud },
];

class HubPanelErrorBoundary extends Component<
  { readonly tab: HubTab; readonly children: ReactNode },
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

function HubPanelFallback({ tab }: { readonly tab: HubTab }) {
  return (
    <div
      data-testid={`workspace-loading-${tab}`}
      className="flex h-full min-h-[240px] w-full items-center justify-center gap-2 text-xs text-[var(--fg-muted)]"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
    </div>
  );
}

export interface HubShellProps {
  readonly isVisible?: boolean;
}

export function HubShell({ isVisible = true }: HubShellProps) {
  const { t } = useI18n();
  const { hubTab, hubSidebarOpen, navigateTo, sendDraftToStudio } = useWorkspaceNavigation();
  const [visitedHubTabs, setVisitedHubTabs] = useState<ReadonlySet<HubTab>>(
    () => new Set<HubTab>([hubTab]),
  );

  if (!visitedHubTabs.has(hubTab)) {
    setVisitedHubTabs((prev) => (prev.has(hubTab) ? prev : new Set([...prev, hubTab])));
  }

  const handleSelectScene = useCallback(
    (collectionId: string, sceneId: string) => {
      sendDraftToStudio({
        title: "",
        positive: "",
        negative: "",
        collectionId,
        sceneId,
        source: "history",
      });
    },
    [sendDraftToStudio],
  );

  return (
    <div className="hub-shell" data-testid="hub-shell">
      <Sidebar open={hubSidebarOpen} width={212}>
        <div className="hub-shell__sidebar-header">{t("space.hub")}</div>
        <nav aria-label={t("space.hub")} className="hub-shell__nav">
          {HUB_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = hubTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`hub-nav-${item.id}`}
                data-active={active ? "true" : "false"}
                aria-current={active ? "page" : undefined}
                onClick={() => navigateTo("hub", item.id)}
                onPointerEnter={() => void HUB_LOADERS[item.id]()}
                onFocus={() => void HUB_LOADERS[item.id]()}
                className="hub-shell__nav-item"
              >
                <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate">{t(item.labelKey)}</span>
              </button>
            );
          })}
        </nav>
      </Sidebar>

      <div className="hub-shell__panels">
        {HUB_ITEMS.map((item) => {
          const isCurrent = hubTab === item.id;
          if (!isCurrent && !visitedHubTabs.has(item.id)) return null;
          return (
            <section
              key={item.id}
              role="tabpanel"
              hidden={!isCurrent}
              data-hub-panel={item.id}
              data-workspace-panel={item.id}
              data-testid={isVisible && isCurrent ? `workspace-${item.id}` : undefined}
              className="hub-shell__panel motion-view"
            >
              <HubPanelErrorBoundary tab={item.id}>
                <Suspense fallback={<HubPanelFallback tab={item.id} />}>
                  {item.id === "vision" ? (
                    <LazyVisionWorkspaceView />
                  ) : item.id === "runs" ? (
                    <LazyRunsWorkspaceView onSelectScene={handleSelectScene} />
                  ) : item.id === "lora" ? (
                    <LazyLoraWorkspaceView />
                  ) : (
                    <LazyComputeWorkspaceView />
                  )}
                </Suspense>
              </HubPanelErrorBoundary>
            </section>
          );
        })}
      </div>
    </div>
  );
}
