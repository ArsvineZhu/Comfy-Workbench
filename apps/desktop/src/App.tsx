import { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, FileText, FolderOpen, Layers, Loader2, Palette, Sliders, Terminal } from "lucide-react";
import { api, getBackendConfig, openLocalPath, pingBackend } from "@/api/client";
import type {
  ComputeStatus,
  JobSnapshot,
  JobSummary,
  ModelStatus,
  StudioSettings,
  StudioTab,
  SystemInfo,
  VisionComputeMode,
} from "@/api/types";
import { AppPreferencesDialog } from "@/components/AppPreferencesDialog";
import { StudioEnvironmentPopover } from "@/components/StudioEnvironmentPopover";
import { TerminalTray, type TerminalTrayMode } from "@/components/TerminalTray";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider, type MessageKey, useI18n } from "@/i18n";
import {
  type AppearanceSettings,
  applyAppearance,
  extractAppearance,
  loadCachedAppearance,
  saveCachedAppearance,
} from "@/lib/appearance";
import { copyToClipboard } from "@/lib/clipboard";
import { cn, errorMessage } from "@/lib/utils";
import { ComputeView } from "@/views/ComputeView";
import { LoraView } from "@/views/LoraView";
import { PromptHistoryView } from "@/views/PromptHistoryView";
import { VisionView } from "@/views/VisionView";

const NAV_TABS: Array<{ id: StudioTab; labelKey: MessageKey; icon: typeof Palette }> = [
  { id: "vision", labelKey: "nav.vision", icon: Palette },
  { id: "prompts", labelKey: "nav.prompts", icon: FileText },
  { id: "lora", labelKey: "nav.lora", icon: Layers },
  { id: "compute", labelKey: "nav.compute", icon: Cloud },
];

export function App() {
  const [prefs, setPrefs] = useState<AppearanceSettings>(() => loadCachedAppearance());

  useEffect(() => {
    applyAppearance(prefs);
    if (prefs.appearance !== "system") {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyAppearance(prefs);
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  }, [prefs]);

  return (
    <I18nProvider locale={prefs.locale}>
      <StudioShell prefs={prefs} onUpdatePrefsState={setPrefs} />
    </I18nProvider>
  );
}

function StudioShell({
  prefs,
  onUpdatePrefsState,
}: {
  prefs: AppearanceSettings;
  onUpdatePrefsState: React.Dispatch<React.SetStateAction<AppearanceSettings>>;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<StudioTab>("vision");
  const [online, setOnline] = useState(false);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [models, setModels] = useState<ModelStatus[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [computeStatus, setComputeStatus] = useState<ComputeStatus | null>(null);
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const [terminalMode, setTerminalMode] = useState<TerminalTrayMode>("closed");
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: "default" | "error" } | null>(null);

  const toastTimer = useRef<number | null>(null);
  const jobOffsetRef = useRef(0);
  const syncedSettingsRef = useRef(false);

  useEffect(() => {
    return () => {
      if (toastTimer.current !== null) {
        window.clearTimeout(toastTimer.current);
      }
    };
  }, []);

  const updateActiveJob = useCallback(
    (next: JobSnapshot | null | ((prev: JobSnapshot | null) => JobSnapshot | null)) => {
      setActiveJob((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        jobOffsetRef.current = resolved?.nextOffset ?? 0;
        return resolved;
      });
    },
    [],
  );

  const notify = useCallback((text: string, tone: "default" | "error" = "default") => {
    setToast({ text, tone });
    if (toastTimer.current !== null) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const refreshEnvironment = useCallback(async () => {
    try {
      const cfg = await getBackendConfig().catch(() => null);
      if (cfg?.spawnError) {
        setSpawnError(cfg.spawnError);
      }
      const alive = await pingBackend();
      if (!alive) {
        setOnline(false);
        return;
      }
      const [sysRes, mdlRes, jobRes] = await Promise.all([
        api.getSystemInfo(),
        api.getModelsStatus(),
        api.listJobs(),
      ]);
      setOnline(true);
      setSpawnError(null);
      setSystemInfo(sysRes);
      if (!syncedSettingsRef.current) {
        syncedSettingsRef.current = true;
        const loaded = extractAppearance(sysRes.settings);
        onUpdatePrefsState(loaded);
        saveCachedAppearance(loaded);
      }
      setModels(mdlRes.models);
      setJobs(jobRes.jobs);
      void api
        .getComputeStatus()
        .then((comp) => setComputeStatus(comp))
        .catch(() => undefined);
    } catch {
      setOnline(false);
    }
  }, [onUpdatePrefsState]);

  useEffect(() => {
    void refreshEnvironment();
    const intervalMs = online ? 15000 : 400;
    const timer = window.setInterval(() => void refreshEnvironment(), intervalMs);
    return () => window.clearInterval(timer);
  }, [online, refreshEnvironment]);

  useEffect(() => {
    const jobId = activeJob?.id;
    const jobStatus = activeJob?.status;
    if (!jobId || jobStatus !== "running") {
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const delta = await api.getJob(jobId, jobOffsetRef.current);
        if (cancelled) {
          return;
        }
        jobOffsetRef.current = delta.nextOffset;
        updateActiveJob((prev) =>
          prev && prev.id === delta.id ? { ...delta, lines: [...prev.lines, ...delta.lines] } : delta,
        );
        if (delta.status !== "running") {
          void refreshEnvironment();
          notify(
            delta.status === "succeeded"
              ? t("job.completed", { label: delta.label })
              : delta.error || t("job.ended", { label: delta.label }),
            delta.status === "succeeded" ? "default" : "error",
          );
        }
      } catch {
        // Ignore transient poll errors while backend finishes streaming.
      }
    };
    const timer = window.setInterval(() => void poll(), 1100);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeJob?.id, activeJob?.status, notify, refreshEnvironment, t, updateActiveJob]);

  const handleUpdateSettings = async (patch: Partial<StudioSettings>, silent = false) => {
    try {
      const { settings } = await api.updateSettings(patch);
      setSystemInfo((prev) => (prev ? { ...prev, settings } : prev));
      setComputeStatus((prev) =>
        prev
          ? {
              ...prev,
              defaultTarget: settings.computeTarget,
              defaultGpu: settings.defaultGpu,
              defaultStageProfile: settings.defaultStageProfile,
            }
          : prev,
      );
      if (!silent) {
        notify(t("status.settingsSaved"));
      }
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleChangePrefs = (patch: Partial<AppearanceSettings>) => {
    onUpdatePrefsState((prev) => {
      const next = { ...prev, ...patch };
      saveCachedAppearance(next);
      return next;
    });
    void handleUpdateSettings(patch, true);
  };

  const handleStartJob = useCallback(
    (job: JobSnapshot) => {
      updateActiveJob(job);
      setTerminalMode((prev) => (prev === "expanded" ? "expanded" : "floating"));
    },
    [updateActiveJob],
  );

  const handleSelectTerminalJob = async (jobId: string) => {
    try {
      const snap = await api.getJob(jobId, 0);
      updateActiveJob(snap);
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleDownloadModel = async (id: string) => {
    setDownloadingModelId(id);
    try {
      await api.downloadModel(id);
      await refreshEnvironment();
      notify(t("env.modelsDone"));
    } catch (err) {
      notify(errorMessage(err), "error");
    } finally {
      setDownloadingModelId(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    try {
      const snap = await api.cancelJob(jobId);
      updateActiveJob(snap);
      notify(t("job.cancelSent"));
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleSubmitJobInput = async (jobId: string, text = "\n") => {
    try {
      const snap = await api.sendJobInput(jobId, text);
      updateActiveJob((prev) => (prev && prev.id === snap.id ? { ...snap, lines: prev.lines } : snap));
      notify(t("job.inputSubmitted"));
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleOpenDataDir = async () => {
    if (!systemInfo?.dataDir) {
      return;
    }
    try {
      await openLocalPath(systemInfo.dataDir);
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const openConsole = () => setTerminalMode((m) => (m === "expanded" ? "expanded" : "floating"));
  const runningCount = jobs.filter((job) => job.status === "running").length;

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-screen overflow-hidden bg-[var(--bg-app)] text-[var(--fg-primary)]">
        <aside className="flex w-[212px] shrink-0 flex-col border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)]">
          <div className="flex h-11 items-center justify-between px-3.5 border-b border-[var(--border-hairline)]">
            <div className="flex items-center gap-2 min-w-0">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--cta-bg)] text-[10px] font-bold text-[var(--cta-fg)]">
                CS
              </div>
              <span className="truncate text-xs font-semibold tracking-tight">{t("app.name")}</span>
            </div>
            <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">v0.3</span>
          </div>

          <nav className="flex-1 space-y-1 p-2.5" aria-label={t("app.workspace")}>
            <div className="px-2 pb-1 text-[10px] font-medium tracking-wider text-[var(--fg-muted)]">
              {t("app.workspace")}
            </div>
            {NAV_TABS.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer",
                    active
                      ? "bg-[var(--sidebar-active)] text-[var(--fg-primary)]"
                      : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--fg-primary)]",
                  )}
                >
                  <Icon
                    className={cn("h-4 w-4 shrink-0", active ? "text-[var(--geist-blue)]" : "text-[var(--fg-muted)]")}
                    strokeWidth={1.7}
                  />
                  <span className="truncate">{t(item.labelKey)}</span>
                </button>
              );
            })}
          </nav>

          <div className="space-y-1 border-t border-[var(--border-hairline)] p-2.5">
            <StudioEnvironmentPopover
              online={online}
              systemInfo={systemInfo}
              models={models}
              jobs={jobs}
              downloadingModelId={downloadingModelId}
              onOpenDataDir={() => void handleOpenDataDir()}
              onChangeVisionCompute={(mode: VisionComputeMode) => void handleUpdateSettings({ visionCompute: mode })}
              onDownloadModel={(id) => void handleDownloadModel(id)}
              onRefresh={() => void refreshEnvironment()}
            />

            <button
              type="button"
              onClick={() => setPrefsOpen(true)}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--fg-primary)] transition-colors cursor-pointer"
            >
              <Sliders className="h-3.5 w-3.5 shrink-0" />
              <span className="font-medium truncate">{t("status.prefsButton")}</span>
            </button>
          </div>
        </aside>

        <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
          <main className="flex-1 min-h-0 overflow-hidden">
            {!systemInfo ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{t("status.connecting")}</span>
                </div>
                {spawnError ? (
                  <div className="max-w-md rounded-md border border-[var(--geist-red)]/35 bg-[var(--geist-red-soft)] px-3 py-2 text-xs text-[var(--geist-red)]">
                    {spawnError}
                  </div>
                ) : null}
              </div>
            ) : (
              <>
                <div className={tab === "vision" ? "h-full min-h-0 overflow-hidden" : "hidden"}>
                  <VisionView defaultVisionCompute={systemInfo.settings.visionCompute} onNotify={notify} />
                </div>
                <div className={tab === "prompts" ? "h-full min-h-0 overflow-hidden" : "hidden"}>
                  <PromptHistoryView instances={computeStatus?.instances ?? []} onNotify={notify} />
                </div>
                <div className={tab === "lora" ? "h-full min-h-0 overflow-hidden" : "hidden"}>
                  <LoraView
                    instances={computeStatus?.instances ?? []}
                    visionCompute={systemInfo.settings.visionCompute}
                    defaultGpu={systemInfo.settings.defaultGpu}
                    activeJob={activeJob}
                    onStartJob={handleStartJob}
                    onOpenConsole={openConsole}
                    onNotify={notify}
                  />
                </div>
                <div className={tab === "compute" ? "h-full min-h-0 overflow-hidden" : "hidden"}>
                  <ComputeView
                    status={computeStatus}
                    activeJob={activeJob}
                    onRefreshStatus={refreshEnvironment}
                    onUpdateSettings={(patch) => handleUpdateSettings(patch)}
                    onStartJob={handleStartJob}
                    onOpenConsole={openConsole}
                    onNotify={notify}
                  />
                </div>
              </>
            )}
          </main>

          <footer className="flex h-7 shrink-0 items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 text-[11px] text-[var(--fg-secondary)]">
            <div className="flex items-center gap-3 min-w-0">
              <span className="inline-flex items-center gap-1.5 shrink-0" title={spawnError ?? undefined}>
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-2 w-2 rounded-full",
                    online ? "bg-[var(--geist-green)]" : spawnError ? "bg-[var(--geist-red)]" : "bg-[var(--geist-amber)]",
                  )}
                />
                <span>{online ? t("status.online") : spawnError ? t("status.spawnFailed") : t("status.offline")}</span>
              </span>

              <button
                type="button"
                onClick={() => setTerminalMode((m) => (m === "closed" ? "floating" : "closed"))}
                className={cn(
                  "inline-flex items-center gap-1.5 border-l border-[var(--border-hairline)] pl-3 hover:text-[var(--fg-primary)] transition-colors truncate cursor-pointer",
                  terminalMode !== "closed" && "text-[var(--geist-blue)]",
                )}
              >
                {activeJob?.status === "running" ? (
                  <Loader2 className="h-3 w-3 animate-spin text-[var(--geist-blue)] shrink-0" />
                ) : (
                  <Terminal className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">
                  {activeJob?.status === "running"
                    ? `${activeJob.label}${
                        activeJob.trainProgress?.totalSteps
                          ? ` · ${activeJob.trainProgress.cumulativeStep}/${activeJob.trainProgress.totalSteps}`
                          : ""
                      }`
                    : runningCount > 0
                      ? t("status.bgJobs", { count: runningCount })
                      : t("terminal.toggle")}
                </span>
              </button>
            </div>

            <div className="flex items-center gap-3 min-w-0">
              {toast ? (
                <span
                  title={toast.text}
                  className={cn(
                    "max-w-[520px] truncate font-medium",
                    toast.tone === "error" ? "text-[var(--geist-red)]" : "text-[var(--fg-primary)]",
                  )}
                >
                  {toast.text}
                </span>
              ) : null}

              {systemInfo?.dataDir ? (
                <button
                  type="button"
                  onClick={() => void handleOpenDataDir()}
                  className="inline-flex shrink-0 items-center gap-1 text-[var(--fg-muted)] hover:text-[var(--fg-primary)] transition-colors cursor-pointer"
                  title={systemInfo.dataDir}
                >
                  <FolderOpen className="h-3 w-3" />
                  <span>{t("status.workspaceDir")}</span>
                </button>
              ) : null}
            </div>
          </footer>
        </div>

        <TerminalTray
          mode={terminalMode}
          job={activeJob}
          jobs={jobs}
          onModeChange={setTerminalMode}
          onSelectJob={(id) => void handleSelectTerminalJob(id)}
          onCancel={(id) => void handleCancelJob(id)}
          onCopy={(text) => void copyToClipboard(text).then(() => notify(t("terminal.logCopied")))}
          onSubmitInput={(id, text) => void handleSubmitJobInput(id, text)}
        />

        <AppPreferencesDialog
          open={prefsOpen}
          onOpenChange={setPrefsOpen}
          prefs={prefs}
          onChangePrefs={handleChangePrefs}
        />
      </div>
    </TooltipProvider>
  );
}
