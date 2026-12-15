import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type AppSpace = "studio" | "hub";
export type HubTab = "vision" | "runs" | "lora" | "compute";
export type WorkspaceTab = "studio" | HubTab;

export const HUB_TABS: readonly HubTab[] = ["vision", "runs", "lora", "compute"] as const;
export const WORKSPACE_TABS: readonly WorkspaceTab[] = [
  "studio",
  "runs",
  "vision",
  "compute",
  "lora",
] as const;

export interface NotifyErrorMeta {
  readonly code?: string;
  readonly traceId?: string;
  readonly retryable?: boolean;
}

export type NotifyFn = (
  message: string,
  tone?: "default" | "error",
  detail?: string,
  meta?: NotifyErrorMeta,
) => void;

export interface StudioInboundDraft {
  readonly id: string;
  readonly title: string;
  readonly positive: string;
  readonly negative: string;
  readonly workflowName?: string | null;
  readonly overrides?: Readonly<Record<string, unknown>>;
  readonly inputAssets?: Readonly<Record<string, string>>;
  readonly seedUsed?: number;
  readonly batchSize?: number;
  readonly collectionId?: string | null;
  readonly sceneId?: string | null;
  readonly source: "vision" | "history";
}

export interface WorkspaceNavigationState {
  readonly space: AppSpace;
  readonly hubTab: HubTab;
  readonly activeTab: WorkspaceTab;
  readonly setActiveTab: (tab: WorkspaceTab) => void;
  readonly navigateTo: (space: AppSpace, hubTab?: HubTab) => void;
  readonly studioRailToggleTick: number;
  readonly toggleStudioRail: () => void;
  readonly hubSidebarOpen: boolean;
  readonly setHubSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  readonly inboundVisionSha: string | null;
  readonly sendToVision: (sha256: string) => void;
  readonly consumeVisionSelection: () => void;
  readonly inboundDraft: StudioInboundDraft | null;
  readonly sendDraftToStudio: (draft: Omit<StudioInboundDraft, "id">) => void;
  readonly consumeInboundDraft: () => void;
  readonly terminalOpenRequestTick: number;
  readonly requestOpenTerminal: () => void;
  readonly notify: NotifyFn;
  readonly hasNotifier: () => boolean;
  readonly registerNotifier: (fn: NotifyFn | null) => void;
}

const noop = () => {};
const returnFalse = () => false;

const NavigationContext = createContext<WorkspaceNavigationState>({
  space: "studio",
  hubTab: "vision",
  activeTab: "studio",
  setActiveTab: noop,
  navigateTo: noop,
  studioRailToggleTick: 0,
  toggleStudioRail: noop,
  hubSidebarOpen: true,
  setHubSidebarOpen: noop,
  inboundVisionSha: null,
  sendToVision: noop,
  consumeVisionSelection: noop,
  inboundDraft: null,
  sendDraftToStudio: noop,
  consumeInboundDraft: noop,
  terminalOpenRequestTick: 0,
  requestOpenTerminal: noop,
  notify: noop,
  hasNotifier: returnFalse,
  registerNotifier: noop,
});

function createDraftId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function WorkspaceNavigationProvider({
  initialTab = "studio",
  onNotify,
  children,
}: {
  initialTab?: WorkspaceTab;
  onNotify?: NotifyFn;
  children: ReactNode;
}) {
  const [space, setSpace] = useState<AppSpace>(initialTab === "studio" ? "studio" : "hub");
  const [hubTab, setHubTab] = useState<HubTab>(initialTab === "studio" ? "vision" : initialTab);
  const [studioRailToggleTick, setStudioRailToggleTick] = useState(0);
  const [hubSidebarOpen, setHubSidebarOpen] = useState<boolean>(
    () => typeof window === "undefined" || window.innerWidth >= 960,
  );
  const [inboundVisionSha, setInboundVisionSha] = useState<string | null>(null);
  const [inboundDraft, setInboundDraft] = useState<StudioInboundDraft | null>(null);
  const [terminalOpenRequestTick, setTerminalOpenRequestTick] = useState(0);
  const [notifierBox] = useState<{ fn: NotifyFn | null }>({ fn: null });

  const navigateTo = useCallback((nextSpace: AppSpace, nextHubTab?: HubTab) => {
    setSpace(nextSpace);
    if (nextHubTab) {
      setHubTab(nextHubTab);
    }
  }, []);

  const setActiveTab = useCallback((tab: WorkspaceTab) => {
    if (tab === "studio") {
      setSpace("studio");
    } else {
      setSpace("hub");
      setHubTab(tab);
    }
  }, []);

  const toggleStudioRail = useCallback(() => {
    setStudioRailToggleTick((v) => v + 1);
  }, []);

  const sendToVision = useCallback((sha256: string) => {
    setInboundVisionSha(sha256);
    setSpace("hub");
    setHubTab("vision");
  }, []);

  const consumeVisionSelection = useCallback(() => {
    setInboundVisionSha(null);
  }, []);

  const sendDraftToStudio = useCallback((draft: Omit<StudioInboundDraft, "id">) => {
    setInboundDraft({ ...draft, id: createDraftId() });
    setSpace("studio");
  }, []);

  const consumeInboundDraft = useCallback(() => {
    setInboundDraft(null);
  }, []);

  const requestOpenTerminal = useCallback(() => {
    setTerminalOpenRequestTick((v) => v + 1);
  }, []);

  const registerNotifier = useCallback(
    (fn: NotifyFn | null) => {
      notifierBox.fn = fn;
    },
    [notifierBox],
  );

  const hasNotifier = useCallback(
    () => (notifierBox.fn ?? onNotify ?? null) !== null,
    [notifierBox, onNotify],
  );

  const notify = useCallback<NotifyFn>(
    (message, tone = "default", detail, meta) => {
      (notifierBox.fn ?? onNotify)?.(message, tone, detail, meta);
    },
    [notifierBox, onNotify],
  );

  const activeTab: WorkspaceTab = space === "studio" ? "studio" : hubTab;

  const value = useMemo<WorkspaceNavigationState>(
    () => ({
      space,
      hubTab,
      activeTab,
      setActiveTab,
      navigateTo,
      studioRailToggleTick,
      toggleStudioRail,
      hubSidebarOpen,
      setHubSidebarOpen,
      inboundVisionSha,
      sendToVision,
      consumeVisionSelection,
      inboundDraft,
      sendDraftToStudio,
      consumeInboundDraft,
      terminalOpenRequestTick,
      requestOpenTerminal,
      notify,
      hasNotifier,
      registerNotifier,
    }),
    [
      activeTab,
      consumeInboundDraft,
      consumeVisionSelection,
      hasNotifier,
      hubSidebarOpen,
      hubTab,
      inboundDraft,
      inboundVisionSha,
      navigateTo,
      notify,
      registerNotifier,
      requestOpenTerminal,
      sendDraftToStudio,
      sendToVision,
      setActiveTab,
      space,
      studioRailToggleTick,
      terminalOpenRequestTick,
      toggleStudioRail,
    ],
  );

  return createElement(NavigationContext.Provider, { value }, children);
}

export function useWorkspaceNavigation(): WorkspaceNavigationState {
  return useContext(NavigationContext);
}
