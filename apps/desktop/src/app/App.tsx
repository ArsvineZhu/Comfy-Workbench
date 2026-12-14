import { useCallback, useEffect, useMemo, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { APIError, HostStatus } from "@comfy-workbench/protocol";
import { DEFAULT_APPEARANCE, extractAppearance, useAppearanceDocumentSync } from "@/infra/appearance";
import { I18nProvider, type Locale } from "@/infra/i18n";
import { getBootStatus } from "@/infra/ipc";
import { WorkspaceNavigationProvider, type WorkspaceTab } from "@/infra/navigation";
import { createWorkbenchQueryClient, useOpQuery, WorkbenchEventSync } from "@/infra/query";
import { SafetyShieldProvider, TooltipProvider } from "@/ui";
import { AppShell } from "./AppShell";
import { BootFailureScreen } from "./BootFailureScreen";

interface BootCheckState {
  readonly loading: boolean;
  readonly status: HostStatus;
  readonly bootError?: APIError;
}

const INITIAL_BOOT_STATE: BootCheckState = {
  loading: true,
  status: { kind: "starting", build: "desktop", runningJobs: 0, openProposals: 0, pendingApprovals: 0, pendingLogins: 0 },
};

function WorkbenchRoot({ initialTab }: { initialTab?: WorkspaceTab }) {
  const [boot, setBoot] = useState<BootCheckState>(INITIAL_BOOT_STATE);
  const [localeOverride, setLocaleOverride] = useState<Locale | null>(null);

  const checkBoot = useCallback(async () => {
    setBoot((prev) => ({ ...prev, loading: true }));
    const res = await getBootStatus();
    setBoot({ loading: false, status: res.status, bootError: res.bootError ?? res.status.error });
  }, []);

  useEffect(() => { void checkBoot(); }, [checkBoot]);

  const isReady = !boot.loading && boot.status.kind === "ready" && !boot.bootError;
  const configQuery = useOpQuery("config.list", {}, { enabled: isReady });
  const appearance = useMemo(() => (isReady ? extractAppearance(configQuery.data) : DEFAULT_APPEARANCE), [configQuery.data, isReady]);
  useAppearanceDocumentSync(appearance);

  return (
    <I18nProvider locale={localeOverride ?? appearance.locale} setLocale={setLocaleOverride}>
      <SafetyShieldProvider initialPolicy="blur">
        <TooltipProvider>
          {boot.loading ? (
            <div data-testid="boot-loading" className="flex h-dvh w-full items-center justify-center bg-[var(--bg-app)] text-xs text-[var(--fg-muted)]">
              Comfy Workbench
            </div>
          ) : boot.status.kind === "failed" || boot.bootError ? (
            <BootFailureScreen status={boot.status} bootError={boot.bootError} onRetry={() => void checkBoot()} retrying={boot.loading} />
          ) : (
            <WorkspaceNavigationProvider initialTab={initialTab}>
              <WorkbenchEventSync />
              <AppShell initialHostStatus={boot.status} />
            </WorkspaceNavigationProvider>
          )}
        </TooltipProvider>
      </SafetyShieldProvider>
    </I18nProvider>
  );
}

export function App({ queryClient, initialTab }: { readonly queryClient?: QueryClient; readonly initialTab?: WorkspaceTab }) {
  const [internalClient] = useState<QueryClient>(() => createWorkbenchQueryClient());
  return (
    <QueryClientProvider client={queryClient ?? internalClient}>
      <WorkbenchRoot initialTab={initialTab} />
    </QueryClientProvider>
  );
}
