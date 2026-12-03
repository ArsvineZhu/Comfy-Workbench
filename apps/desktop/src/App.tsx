import { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, FileText, FolderOpen, Layers, Loader2, Moon, Palette, Sun } from "lucide-react";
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
import { StudioEnvironmentPopover } from "@/components/StudioEnvironmentPopover";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn, errorMessage } from "@/lib/utils";
import { ComputeView } from "@/views/ComputeView";
import { LoraView } from "@/views/LoraView";
import { PromptHistoryView } from "@/views/PromptHistoryView";
import { VisionView } from "@/views/VisionView";

const NAV_TABS: Array<{ id: StudioTab; label: string; icon: typeof Palette }> = [
  { id: "vision", label: "素材与视觉", icon: Palette },
  { id: "prompts", label: "提示词与历史", icon: FileText },
  { id: "lora", label: "LoRA 工坊", icon: Layers },
  { id: "compute", label: "云端算力", icon: Cloud },
];

export function App() {
  const [tab, setTab] = useState<StudioTab>("vision");
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [online, setOnline] = useState(false);
  const [spawnError, setSpawnError] = useState<string | null>(null);
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [models, setModels] = useState<ModelStatus[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [computeStatus, setComputeStatus] = useState<ComputeStatus | null>(null);
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: "default" | "error" } | null>(null);

  const toastTimer = useRef<number | null>(null);
  const jobOffsetRef = useRef(0);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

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
      setModels(mdlRes.models);
      setJobs(jobRes.jobs);
      void api
        .getComputeStatus()
        .then((comp) => setComputeStatus(comp))
        .catch(() => undefined);
    } catch {
      setOnline(false);
    }
  }, []);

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
            delta.status === "succeeded" ? `${delta.label} 已完成` : delta.error || `${delta.label} 已结束`,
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
  }, [activeJob?.id, activeJob?.status, notify, refreshEnvironment, updateActiveJob]);

  const handleUpdateSettings = async (patch: Partial<StudioSettings>) => {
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
      notify("设置已保存");
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleDownloadModel = async (id: string) => {
    setDownloadingModelId(id);
    try {
      await api.downloadModel(id);
      await refreshEnvironment();
      notify("模型下载完成");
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
      notify("已发送取消请求");
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleSubmitJobInput = async (jobId: string, text = "\n") => {
    try {
      const snap = await api.sendJobInput(jobId, text);
      updateActiveJob((prev) => (prev && prev.id === snap.id ? { ...snap, lines: prev.lines } : snap));
      notify("已提交授权确认，继续执行");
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
              <span className="truncate text-xs font-semibold tracking-tight">ComfyStudio</span>
            </div>
            <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">v0.3</span>
          </div>

          <nav className="flex-1 space-y-1 p-2.5" aria-label="主导航">
            <div className="px-2 pb-1 text-[10px] font-medium tracking-wider text-[var(--fg-muted)]">
              工作区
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
                  <span className="truncate">{item.label}</span>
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
              onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--fg-primary)] transition-colors cursor-pointer"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5 shrink-0" /> : <Moon className="h-3.5 w-3.5 shrink-0" />}
              <span className="font-medium">{theme === "dark" ? "切换浅色外观" : "切换深色外观"}</span>
            </button>
          </div>
        </aside>

        <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
          <main className="flex-1 min-h-0 overflow-hidden">
            {!systemInfo ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                <div className="flex items-center gap-2 text-xs text-[var(--fg-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在连接便携工作区</span>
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
                    onStartJob={(job) => updateActiveJob(job)}
                    onCancelJob={(id) => void handleCancelJob(id)}
                    onSubmitJobInput={(id, text) => void handleSubmitJobInput(id, text)}
                    onNotify={notify}
                  />
                </div>
                <div className={tab === "compute" ? "h-full min-h-0 overflow-hidden" : "hidden"}>
                  <ComputeView
                    status={computeStatus}
                    activeJob={activeJob}
                    onRefreshStatus={refreshEnvironment}
                    onUpdateSettings={handleUpdateSettings}
                    onStartJob={(job) => updateActiveJob(job)}
                    onCancelJob={(id) => void handleCancelJob(id)}
                    onSubmitJobInput={(id, text) => void handleSubmitJobInput(id, text)}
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
                <span>{online ? "本地服务在线" : spawnError ? "后端启动失败" : "连接中"}</span>
              </span>

              {activeJob?.status === "running" ? (
                <button
                  type="button"
                  onClick={() => setTab(activeJob.kind.startsWith("lora-") ? "lora" : "compute")}
                  className="inline-flex items-center gap-1.5 border-l border-[var(--border-hairline)] pl-3 text-[var(--geist-blue)] hover:underline truncate cursor-pointer"
                >
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                  <span className="truncate">
                    {activeJob.label}
                    {activeJob.trainProgress?.totalSteps
                      ? ` · ${activeJob.trainProgress.cumulativeStep}/${activeJob.trainProgress.totalSteps}`
                      : ""}
                  </span>
                </button>
              ) : runningCount > 0 ? (
                <span className="border-l border-[var(--border-hairline)] pl-3 tabular-mono text-[var(--geist-blue)]">
                  后台任务 {runningCount}
                </span>
              ) : null}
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
                  <span>工作区目录</span>
                </button>
              ) : null}
            </div>
          </footer>
        </div>
      </div>
    </TooltipProvider>
  );
}
