import { createContext, createElement, useContext, useMemo, useState, type ReactNode } from "react";

export type WorkspaceTab = "studio" | "runs" | "vision" | "compute" | "lora";

export const WORKSPACE_TABS: readonly WorkspaceTab[] = [
  "studio",
  "runs",
  "vision",
  "compute",
  "lora",
] as const;

export interface WorkspaceNavigationState {
  readonly activeTab: WorkspaceTab;
  readonly setActiveTab: (tab: WorkspaceTab) => void;
}

const NavigationContext = createContext<WorkspaceNavigationState>({
  activeTab: "studio",
  setActiveTab: () => {},
});

export function WorkspaceNavigationProvider({
  initialTab = "studio",
  children,
}: {
  initialTab?: WorkspaceTab;
  children: ReactNode;
}) {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>(initialTab);
  const value = useMemo(() => ({ activeTab, setActiveTab }), [activeTab]);
  return createElement(NavigationContext.Provider, { value }, children);
}

export function useWorkspaceNavigation(): WorkspaceNavigationState {
  return useContext(NavigationContext);
}
