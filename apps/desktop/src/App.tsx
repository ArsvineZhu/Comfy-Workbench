import { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, FileText, Layers, Loader2, Moon, Palette, Sun } from "lucide-react";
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
import { FloatingStatusPill } from "@/components/FloatingStatusPill";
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
  const [systemInfo, setSystemInfo] = useState<SystemInfo | null>(null);
  const [models, setModels] = useState<ModelStatus[]>([]);
  const [jobs, setJobs] = useState<JobSummary[]>([]);
  const [computeStatus, setComputeStatus] = useState<ComputeStatus | null>(null);
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const [downloadingModelId, setDownloadingModelId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: "default" | "error" } | null>(null);

  const toastTimer = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  const notify = useCallback((text: string, tone: "default" | "error" = "default") => {
    setToast({ text, tone });
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const refreshEnvironment = useCallback(async () => {
    try {
      const alive = await pingBackend();
      if (!alive) {
        setOnline(false);
        return;
      }
      await getBackendConfig();
      const [sysRes, mdlRes, jobRes] = await Promise.all([
        api.getSystemInfo(),
        api.getModelsStatus(),
        api.listJobs(),
      ]);
      setOnline(true);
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
    const intervalMs = online ? 15000 : 350;
    const timer = window.setInterval(() => void refreshEnvironment(), intervalMs);
    return () => window.clearInterval(timer);
  }, [online, refreshEnvironment]);

  useEffect(() => {
    if (!activeJob || activeJob.status !== "running") {
      return;
    }
    let cancelled = false;
    const poll = async () => {
      try {
        const delta = await api.getJob(activeJob.id, activeJob.nextOffset);
        if (cancelled) {
          return;
        }
        setActiveJob((prev) =>
          prev && prev.id === delta.id
            ? { ...delta, lines: [...prev.lines, ...delta.lines] }
            : delta,
        );
        if (delta.status !== "running") {
          void refreshEnvironment();
          notify(delta.status === "succeeded" ? `${delta.label} 已完成` : delta.error || `${delta.label} 已结束`, delta.status === "succeeded" ? "default" : "error");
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
  }, [activeJob?.id, activeJob?.status, activeJob?.nextOffset, notify, refreshEnvironment]);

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
      setActiveJob(snap);
      notify("已发送取消请求");
    } catch (err) {
      notify(errorMessage(err), "error");
    }
  };

  const handleSubmitJobInput = async (jobId: string, text = "\n") => {
    try {
      const snap = await api.sendJobInput(jobId, text);
      setActiveJob((prev) => (prev && prev.id === snap.id ? { ...snap, lines: prev.lines } : snap));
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

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-screen flex-col overflow-hidden bg-[var(--bg-app)] text-[var(--fg-primary)]">
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4">
          <div className="flex items-center gap-4 min-w-0">
            <div className="flex items-center gap-2 shrink-0">
              <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--cta-bg)] text-[11px] font-bold text-[var(--cta-fg)]">
                CS
              </div>
              <span className="text-xs font-semibold tracking-tight">ComfyStudio</span>
            </div>

            <nav className="flex items-center gap-1" aria-label="主导航">
              {NAV_TABS.map((item) => {
                const Icon = item.icon;
                const active = tab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setTab(item.id)}
                    className={cn(
                      "inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer",
                      active
                        ? "bg-[var(--bg-elevated)] text-[var(--fg-primary)] border border-[var(--border-strong)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] hover:bg-[var(--bg-elevated)]/60 border border-transparent",
                    )}
                  >
                    <Icon className="h-3.5 w-3.5" strokeWidth={1.6} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {toast ? (
              <div
                className={cn(
                  "max-w-[260px] truncate rounded-full border px-2.5 py-0.5 text-[11px]",
                  toast.tone === "error"
                    ? "border-[var(--geist-red)]/40 bg-[var(--geist-red-soft)] text-[var(--geist-red)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-primary)]",
                )}
              >
                {toast.text}
              </div>
            ) : null}

            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
              aria-label="切换深浅色主题"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] cursor-pointer"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </header>

        <main className="flex-1 overflow-y-auto px-5 py-4">
          <div className="mx-auto max-w-[1320px]">
            {!systemInfo ? (
              <div className="flex h-[65vh] items-center justify-center gap-2 text-xs text-[var(--fg-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>正在连接便携工作区</span>
              </div>
            ) : null}
            {systemInfo && tab === "vision" ? (
              <VisionView
                defaultVisionCompute={systemInfo.settings.visionCompute}
                onNotify={notify}
              />
            ) : null}
            {systemInfo && tab === "prompts" ? (
              <PromptHistoryView instances={computeStatus?.instances ?? []} onNotify={notify} />
            ) : null}
            {systemInfo && tab === "lora" ? (
              <LoraView
                instances={computeStatus?.instances ?? []}
                visionCompute={systemInfo.settings.visionCompute}
                defaultGpu={systemInfo.settings.defaultGpu}
                activeJob={activeJob}
                onStartJob={(job) => setActiveJob(job)}
                onCancelJob={(id) => void handleCancelJob(id)}
                onSubmitJobInput={(id, text) => void handleSubmitJobInput(id, text)}
                onNotify={notify}
              />
            ) : null}
            {systemInfo && tab === "compute" ? (
              <ComputeView
                status={computeStatus}
                activeJob={activeJob}
                onRefreshStatus={refreshEnvironment}
                onUpdateSettings={handleUpdateSettings}
                onStartJob={(job) => setActiveJob(job)}
                onCancelJob={(id) => void handleCancelJob(id)}
                onSubmitJobInput={(id, text) => void handleSubmitJobInput(id, text)}
                onNotify={notify}
              />
            ) : null}
          </div>
        </main>

        <FloatingStatusPill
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
      </div>
    </TooltipProvider>
  );
}
