import { useEffect, useMemo, useRef, useState } from "react";
import type { JobOutputLine, JobStatus, JobView } from "@comfy-workbench/protocol";
import {
  ArrowDown,
  Copy,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Square,
  Terminal,
  WrapText,
  X,
} from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import {
  DEFAULT_JOB_LIST_INPUT,
  liveJobStreamStore,
  useLiveJobOutputs,
  useOpMutation,
  useOpQuery,
} from "@/infra/query";
import { Badge } from "./badge";
import { Button } from "./button";
import { ConfirmDialog } from "./confirm-dialog";
import { InteractivePromptBanner } from "./InteractivePromptBanner";
import { JobProgressBar } from "./JobProgressBar";
import { JobStatusBadge } from "./JobStatusBadge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";
import { ActionTip } from "./tooltip";
import { cn, copyToClipboard } from "./utils";

export type TerminalTrayMode = "closed" | "floating" | "docked";

const EMPTY_JOBS: readonly JobView[] = [];
const EMPTY_OUTPUT_LINES: readonly JobOutputLine[] = [];

export interface TerminalDrawerProps {
  readonly mode?: TerminalTrayMode;
  readonly onModeChange?: (mode: TerminalTrayMode) => void;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly jobs?: readonly JobView[];
  readonly selectedJobId?: string | null;
  readonly onSelectJobId?: (jobId: string) => void;
  readonly onNotify?: (message: string, tone?: "default" | "error") => void;
}

interface CoalescedJobOption {
  readonly id: string;
  readonly label: string;
  readonly status: JobStatus;
  readonly mergedCount: number;
}

function isActiveJobStatus(status: JobStatus): boolean {
  return (
    status === "running" ||
    status === "waitingInput" ||
    status === "awaitingApproval" ||
    status === "queued"
  );
}

function activeStatusLabelKey(status: JobStatus): MessageKey | null {
  if (status === "waitingInput") return "job.status.waitingInput";
  if (status === "awaitingApproval") return "job.status.awaitingApproval";
  if (status === "queued") return "job.status.queued";
  if (status === "running") return "job.status.running";
  return null;
}

function isTrainJobKind(kind: string): boolean {
  return kind.includes("train");
}

export function foldTerminalLine(raw: string): string {
  if (!raw.includes("\r")) return raw;
  const segments = raw.split("\r").filter((seg) => seg.trim().length > 0);
  return (segments.at(-1) ?? raw).trimEnd();
}

export function TerminalDrawer({
  mode,
  onModeChange,
  open,
  onOpenChange,
  jobs: jobsProp,
  selectedJobId,
  onSelectJobId,
  onNotify,
}: TerminalDrawerProps) {
  const { t } = useI18n();
  const effectiveMode: TerminalTrayMode = mode ?? (open ? "floating" : "closed");
  const isOpen = effectiveMode !== "closed";

  const [internalJobId, setInternalJobId] = useState<string>("");
  const [uiPrefs, setUiPrefs] = useState({ wrapLines: true, trayHeight: 360 });
  const [scrollSession, setScrollSession] = useState<{
    readonly jobId: string;
    readonly followOutput: boolean;
    readonly seenAtPause: number;
  }>({ jobId: "", followOutput: true, seenAtPause: 0 });
  const [confirmStopJobId, setConfirmStopJobId] = useState<string | null>(null);

  const logRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ y: number; height: number } | null>(null);

  const jobsQuery = useOpQuery("job.list", DEFAULT_JOB_LIST_INPUT, {
    enabled: isOpen && jobsProp === undefined,
  });
  const jobs = jobsProp ?? jobsQuery.data ?? EMPTY_JOBS;

  const jobOptions = useMemo<readonly CoalescedJobOption[]>(() => {
    const active: CoalescedJobOption[] = [];
    const terminalGroups = new Map<
      string,
      { id: string; label: string; status: JobStatus; mergedCount: number }
    >();
    for (const item of jobs) {
      const displayLabel = item.label || item.kind;
      if (isActiveJobStatus(item.status)) {
        active.push({
          id: item.id,
          label: displayLabel,
          status: item.status,
          mergedCount: 1,
        });
        continue;
      }
      const groupKey = `${item.kind}::${displayLabel}::${item.status}`;
      const existing = terminalGroups.get(groupKey);
      if (existing) {
        existing.mergedCount += 1;
      } else {
        terminalGroups.set(groupKey, {
          id: item.id,
          label: displayLabel,
          status: item.status,
          mergedCount: 1,
        });
      }
    }
    return [...active, ...terminalGroups.values()];
  }, [jobs]);

  const activeJobId = useMemo(() => {
    if (selectedJobId && jobs.some((j) => j.id === selectedJobId)) return selectedJobId;
    if (internalJobId && jobs.some((j) => j.id === internalJobId)) return internalJobId;
    return jobs.find((j) => isActiveJobStatus(j.status))?.id ?? jobs[0]?.id ?? "";
  }, [internalJobId, jobs, selectedJobId]);

  const currentJob = jobs.find((j) => j.id === activeJobId) ?? null;
  const initialOutputQuery = useOpQuery(
    "job.output",
    { id: activeJobId, limit: 400 },
    { enabled: Boolean(isOpen && activeJobId) },
  );

  useEffect(() => {
    if (activeJobId && initialOutputQuery.data?.length) {
      liveJobStreamStore.seedOutputs(activeJobId, initialOutputQuery.data);
    }
  }, [activeJobId, initialOutputQuery.data]);

  const liveLines = useLiveJobOutputs(activeJobId);
  const lines = liveLines.length > 0 ? liveLines : (initialOutputQuery.data ?? EMPTY_OUTPUT_LINES);
  const lineCount = lines.length;

  const followOutput = scrollSession.jobId === activeJobId ? scrollSession.followOutput : true;
  const unseenLines = followOutput
    ? 0
    : Math.max(
        0,
        lineCount - (scrollSession.jobId === activeJobId ? scrollSession.seenAtPause : 0),
      );

  useEffect(() => {
    if (isOpen && followOutput && lineCount > 0 && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [followOutput, isOpen, lineCount]);

  useEffect(() => {
    if (!isOpen) return;
    const onMove = (e: PointerEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      const maxH = Math.max(260, Math.round(window.innerHeight * 0.72));
      const next = Math.min(maxH, Math.max(200, start.height + (start.y - e.clientY)));
      setUiPrefs((prev) => ({ ...prev, trayHeight: next }));
    };
    const onUp = () => {
      dragStartRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [isOpen]);

  const cancelMut = useOpMutation("job.cancel");

  if (!isOpen) return null;

  const setMode = (next: TerminalTrayMode) => {
    onModeChange?.(next);
    onOpenChange?.(next !== "closed");
  };

  const handleSelectJob = (nextId: string) => {
    setInternalJobId(nextId);
    setScrollSession({ jobId: nextId, followOutput: true, seenAtPause: 0 });
    onSelectJobId?.(nextId);
  };

  const pauseFollow = () => {
    setScrollSession({ jobId: activeJobId, followOutput: false, seenAtPause: lineCount });
  };

  const jumpToBottom = () => {
    setScrollSession({ jobId: activeJobId, followOutput: true, seenAtPause: lineCount });
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  };

  const isTrainJob = currentJob ? isTrainJobKind(currentJob.kind) : false;
  const confirmStopOpen = Boolean(
    currentJob && isActiveJobStatus(currentJob.status) && confirmStopJobId === currentJob.id,
  );
  const stopTitle = isTrainJob ? t("terminal.stopTitle.train") : t("terminal.stopTitle.task");
  const stopDescription = isTrainJob
    ? t("terminal.stopDesc.train")
    : t("terminal.stopDesc.task", { label: currentJob?.label || currentJob?.kind || "" });

  return (
    <section
      aria-label={t("terminal.title")}
      data-testid="terminal-drawer"
      data-terminal-mode={effectiveMode}
      style={{ height: `${uiPrefs.trayHeight}px` }}
      className={cn(
        "terminal-tray motion-presence",
        effectiveMode === "floating"
          ? "surface-glass terminal-tray--floating"
          : "terminal-tray--docked",
      )}
    >
      <div
        aria-hidden="true"
        title={t("terminal.resizeHandle")}
        onPointerDown={(e) => {
          dragStartRef.current = { y: e.clientY, height: uiPrefs.trayHeight };
        }}
        className="terminal-tray__resize-handle"
      />

      <div className="terminal-tray__header">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--fg-secondary)]" />
          <span className="shrink-0 text-xs font-semibold">{t("terminal.title")}</span>
          {jobOptions.length > 0 ? (
            <div className="min-w-[10.5rem] max-w-[14rem] flex-1">
              <Select value={activeJobId} onValueChange={handleSelectJob}>
                <SelectTrigger aria-label={t("terminal.selectJob")} className="h-7 text-[11px]">
                  <SelectValue placeholder={t("terminal.selectJob")} />
                </SelectTrigger>
                <SelectContent>
                  {jobOptions.map((opt) => {
                    const statusKey = activeStatusLabelKey(opt.status);
                    const attention =
                      opt.status === "waitingInput" || opt.status === "awaitingApproval";
                    return (
                      <SelectItem key={opt.id} value={opt.id}>
                        <span className="terminal-job-option">
                          {isActiveJobStatus(opt.status) ? (
                            <Loader2
                              className={cn(
                                "terminal-job-option__spinner animate-spin",
                                attention && "terminal-job-option__spinner--attention",
                              )}
                            />
                          ) : (
                            <span
                              className={cn(
                                "terminal-job-option__dot",
                                opt.status === "succeeded"
                                  ? "terminal-job-option__dot--succeeded"
                                  : opt.status === "failed"
                                    ? "terminal-job-option__dot--failed"
                                    : "terminal-job-option__dot--cancelled",
                              )}
                            />
                          )}
                          <span className="terminal-job-option__label">{opt.label}</span>
                          {statusKey ? (
                            <span
                              className={cn(
                                "terminal-job-option__status",
                                attention && "terminal-job-option__status--attention",
                              )}
                            >
                              {t(statusKey)}
                            </span>
                          ) : null}
                          {opt.mergedCount > 1 ? (
                            <span className="terminal-job-option__count tabular-mono">
                              ×{opt.mergedCount}
                            </span>
                          ) : null}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {currentJob && !isActiveJobStatus(currentJob.status) ? (
            <JobStatusBadge status={currentJob.status} />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <ActionTip text={followOutput ? t("terminal.followOn") : t("terminal.followPaused")}>
            <Button
              size="sm"
              variant={followOutput ? "secondary" : "outline"}
              onClick={() => (followOutput ? pauseFollow() : jumpToBottom())}
            >
              {followOutput ? (
                <Play className="h-3 w-3 text-[var(--geist-green)]" />
              ) : (
                <Pause className="h-3 w-3 text-[var(--geist-amber)]" />
              )}
              <span>{t(followOutput ? "terminal.followOn" : "terminal.followPaused")}</span>
            </Button>
          </ActionTip>

          <Button
            size="sm"
            variant={uiPrefs.wrapLines ? "secondary" : "ghost"}
            aria-label={t(uiPrefs.wrapLines ? "terminal.wrapOn" : "terminal.wrapOff")}
            onClick={() => setUiPrefs((prev) => ({ ...prev, wrapLines: !prev.wrapLines }))}
          >
            <WrapText className="h-3 w-3" />
            <span>{t(uiPrefs.wrapLines ? "terminal.wrapOn" : "terminal.wrapOff")}</span>
          </Button>

          {currentJob && lines.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("terminal.copyLog")}
              onClick={() => {
                void copyToClipboard(lines.map((l) => foldTerminalLine(l.line)).join("\n")).then(
                  (ok) => {
                    if (ok) onNotify?.(t("common.copied"));
                  },
                );
              }}
            >
              <Copy className="h-3 w-3" />
              <span>{t("terminal.copyLog")}</span>
            </Button>
          ) : null}

          {currentJob && isActiveJobStatus(currentJob.status) ? (
            <Button
              size="sm"
              variant="destructive"
              disabled={cancelMut.isPending}
              onClick={() => setConfirmStopJobId(currentJob.id)}
            >
              <Square className="h-3 w-3" />
              <span>{isTrainJob ? t("terminal.abortTrain") : t("terminal.stopTask")}</span>
            </Button>
          ) : null}

          <Button
            size="icon-sm"
            variant="ghost"
            data-testid="terminal-mode-toggle"
            aria-label={t(effectiveMode === "docked" ? "terminal.floatMode" : "terminal.dockMode")}
            title={t(effectiveMode === "docked" ? "terminal.floatMode" : "terminal.dockMode")}
            onClick={() => setMode(effectiveMode === "docked" ? "floating" : "docked")}
          >
            {effectiveMode === "docked" ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </Button>

          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("terminal.minimize")}
            title={t("terminal.minimize")}
            onClick={() => setMode("closed")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {currentJob?.error && currentJob.status !== "cancelled" ? (
        <div className="shrink-0 border-b border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)] px-3 py-1.5 text-[11px] text-[var(--geist-red)]">
          {currentJob.error.message || currentJob.error.code}
        </div>
      ) : null}

      {currentJob ? (
        <div className="shrink-0 space-y-2 border-b border-[var(--border-hairline)] px-3 py-2">
          <JobProgressBar job={currentJob} />
          <InteractivePromptBanner job={currentJob} />
        </div>
      ) : null}

      <div className="relative min-h-0 flex-1 bg-[var(--bg-app)]">
        <div
          ref={logRef}
          onWheel={(e) => {
            if (e.deltaY < 0 && followOutput) {
              pauseFollow();
            }
          }}
          onScroll={() => {
            const el = logRef.current;
            if (!el) return;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (dist > 28 && followOutput) {
              pauseFollow();
            } else if (dist <= 10 && !followOutput) {
              setScrollSession({
                jobId: activeJobId,
                followOutput: true,
                seenAtPause: lineCount,
              });
            }
          }}
          className={cn(
            "terminal-output h-full overflow-y-auto p-3 text-[var(--fg-secondary)] select-text",
            !uiPrefs.wrapLines && "overflow-x-auto",
          )}
        >
          {!currentJob ? (
            <div className="flex h-full items-center justify-center text-xs text-[var(--fg-muted)]">
              {t("terminal.emptyJobs")}
            </div>
          ) : lines.length === 0 ? (
            <span className="text-xs text-[var(--fg-muted)]">{t("terminal.waitingOutput")}</span>
          ) : (
            lines.map((entry) => (
              <div
                key={`${entry.seq}-${entry.at}`}
                className={cn(
                  "terminal-log-line",
                  uiPrefs.wrapLines
                    ? "terminal-log-line--wrap whitespace-pre-wrap"
                    : "whitespace-pre",
                  entry.stream === "stderr"
                    ? "text-[var(--geist-amber)]"
                    : "text-[var(--fg-primary)]",
                )}
              >
                {foldTerminalLine(entry.line)}
              </div>
            ))
          )}
        </div>

        {!followOutput && currentJob ? (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute right-4 bottom-3 inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-1 text-[11px] font-medium text-[var(--fg-primary)] shadow-lg backdrop-blur-sm hover:border-[var(--geist-blue)]"
          >
            <ArrowDown className="h-3 w-3 text-[var(--geist-blue)]" />
            <span>{t("terminal.jumpToBottom")}</span>
            {unseenLines > 0 ? (
              <Badge variant="blue">{t("terminal.newLines", { count: unseenLines })}</Badge>
            ) : null}
          </button>
        ) : null}
      </div>

      {currentJob ? (
        <ConfirmDialog
          open={confirmStopOpen}
          onOpenChange={(next) => !next && setConfirmStopJobId(null)}
          title={stopTitle}
          description={stopDescription}
          confirmLabel={isTrainJob ? t("terminal.stopConfirmTrain") : t("terminal.stopConfirmTask")}
          variant="destructive"
          busy={cancelMut.isPending}
          onConfirm={() => cancelMut.mutate({ id: currentJob.id })}
        />
      ) : null}
    </section>
  );
}
