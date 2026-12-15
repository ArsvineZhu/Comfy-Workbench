import { useEffect, useMemo, useState } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { HostStatus } from "@comfy-workbench/protocol";
import {
  AppearanceProvider,
  DEFAULT_APPEARANCE,
  extractAppearance,
  useAppearanceDocumentSync,
} from "@/infra/appearance";
import { I18nProvider, translateMessage, type Locale } from "@/infra/i18n";
import { getBootStatus } from "@/infra/ipc";
import { WorkspaceNavigationProvider, type WorkspaceTab } from "@/infra/navigation";
import {
  createWorkbenchQueryClient,
  syncHostUiTuning,
  useOpQuery,
  WorkbenchEventSync,
} from "@/infra/query";
import { initializeScrollbars } from "@/infra/scrollbars";
import { SafetyShieldProvider, TooltipProvider } from "@/ui";
import { AppShell } from "./AppShell";
import { BootFailureScreen } from "./BootFailureScreen";

const INITIAL_HOST_STATUS: HostStatus = {
  kind: "starting",
  build: "desktop",
  runningJobs: 0,
  openProposals: 0,
  pendingApprovals: 0,
  pendingLogins: 0,
};

function WorkbenchRoot({ initialTab }: { initialTab?: WorkspaceTab }) {
  const [localeOverride, setLocaleOverride] = useState<Locale | null>(null);
  const bootQuery = useQuery({
    queryKey: ["wb", "boot"],
    queryFn: getBootStatus,
    retry: false,
  });

  const bootStatus = bootQuery.data?.status ?? INITIAL_HOST_STATUS;
  const bootError = bootQuery.data?.bootError ?? bootStatus.error;
  const isBootLoading = bootQuery.isPending;
  const isReady = !isBootLoading && bootStatus.kind === "ready" && !bootError;

  useEffect(() => {
    if (bootStatus.uiTuning) {
      syncHostUiTuning(bootStatus.uiTuning);
    }
  }, [bootStatus.uiTuning]);

  const configQuery = useOpQuery("config.list", {}, { enabled: isReady });
  const appearance = useMemo(
    () => (isReady ? extractAppearance(configQuery.data) : DEFAULT_APPEARANCE),
    [configQuery.data, isReady],
  );
  useAppearanceDocumentSync(appearance);
  const activeLocale = localeOverride ?? appearance.locale;

  return (
    <AppearanceProvider value={appearance}>
      <I18nProvider locale={activeLocale} setLocale={setLocaleOverride}>
        <SafetyShieldProvider initialPolicy="blur">
          <TooltipProvider>
            {isBootLoading ? (
              <div
                data-testid="boot-loading"
                className="flex h-dvh w-full items-center justify-center bg-[var(--bg-app)] text-xs text-[var(--fg-muted)]"
              >
                {translateMessage(activeLocale, "status.connecting")}
              </div>
            ) : bootStatus.kind === "failed" || bootError ? (
              <BootFailureScreen
                status={bootStatus}
                bootError={bootError}
                onRetry={() => void bootQuery.refetch()}
                retrying={bootQuery.isFetching}
              />
            ) : (
              <WorkspaceNavigationProvider initialTab={initialTab}>
                <WorkbenchEventSync />
                <AppShell initialHostStatus={bootStatus} />
              </WorkspaceNavigationProvider>
            )}
          </TooltipProvider>
        </SafetyShieldProvider>
      </I18nProvider>
    </AppearanceProvider>
  );
}

export function App({
  queryClient,
  initialTab,
}: {
  readonly queryClient?: QueryClient;
  readonly initialTab?: WorkspaceTab;
}) {
  const [internalClient] = useState<QueryClient>(() => createWorkbenchQueryClient());
  useEffect(() => initializeScrollbars(), []);
  return (
    <QueryClientProvider client={queryClient ?? internalClient}>
      <WorkbenchRoot initialTab={initialTab} />
    </QueryClientProvider>
  );
}
