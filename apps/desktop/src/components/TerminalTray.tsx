import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  ShieldAlert,
  Square,
  Terminal,
  WrapText,
  X,
} from "lucide-react";
import {
  getTrainingProgress,
  isJobActiveStatus,
  isJobCancellableStatus,
  isTrainJobKind,
  type JobSnapshot,
  type JobStatus,
  type JobSummary,
} from "@/api/system";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ActionTip } from "@/components/ui/tooltip";
import { type JobLogStore, useJobLogSnapshot } from "@/hooks/jobLogStore";
import { useI18n, type MessageKey } from "@/i18n";
import { openExternalUrl } from "@/lib/platform";
import { formatEta } from "@/lib/trainProgress";
import { cn } from "@/lib/utils";
import "./TerminalTray.css";

interface CoalescedJobOption {
  id: string;
  label: string;
  status: JobStatus;
  mergedCount: number;
}

function terminalGroupKey(item: Pick<JobSummary, "kind" | "label">): { key: string; label: string } {
  if (item.kind === "visionAnalyze" && item.label.startsWith("NSFW scan (")) {
    return { key: `${item.kind}::NSFW scan`, label: "NSFW scan" };
  }
  return { key: `${item.kind}::${item.label}`, label: item.label };
}

function isRunningOrPending(status: JobStatus): boolean {
  return isJobActiveStatus(status) || status === "awaitingApproval" || status === "cancelling";
}

function activeStatusLabelKey(status: JobStatus): MessageKey | null {
  if (status === "waitingInput") return "job.status.waitingInput";
  if (status === "awaitingApproval") return "job.status.awaitingApproval";
  if (status === "cancelling") return "job.status.cancelled";
  if (isJobActiveStatus(status)) return "job.status.running";
  return null;
}

export type TerminalTrayMode = "closed" | "floating" | "expanded";

interface TerminalTrayProps {
  mode: TerminalTrayMode;
  job: JobSnapshot | null;
  logStore?: JobLogStore;
  reconnecting: boolean;
  missing: boolean;
  jobs: JobSummary[];
  onModeChange: (mode: TerminalTrayMode) => void;
  onSelectJob: (jobId: string) => void;
  onCancel: (jobId: string) => void;
  onApprove?: (jobId: string, approved: boolean, reason?: string) => void | Promise<void>;
  onCopy: (text: string) => void;
  onSubmitInput?: (jobId: string, text?: string, promptId?: string) => void | Promise<void>;
}

export function TerminalTray({
  mode,
  job,
  logStore,
  reconnecting,
  missing,
  jobs,
  onModeChange,
  onSelectJob,
  onCancel,
  onApprove,
  onCopy,
  onSubmitInput,
}: TerminalTrayProps) {
  const { t } = useI18n();
  const logState = useJobLogSnapshot(logStore);
  const lines = logStore && logState.jobId === job?.id ? logState.lines : (job?.lines ?? []);
  const totalLines = logStore && logState.jobId === job?.id ? logState.totalLines : lines.length;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const prevJobIdRef = useRef<string | null>(null);
  const prevLineCountRef = useRef(0);
  const dragStartRef = useRef<{ y: number; height: number } | null>(null);
  const lastOpenModeRef = useRef<"floating" | "expanded">("floating");
  if (mode !== "closed") lastOpenModeRef.current = mode;
  const displayMode = mode === "closed" ? lastOpenModeRef.current : mode;

  const [followOutput, setFollowOutput] = useState(true);
  const [unseenLines, setUnseenLines] = useState(0);
  const [wrapLines, setWrapLines] = useState(true);
  const [floatingHeight, setFloatingHeight] = useState(360);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);
  const [submittingInput, setSubmittingInput] = useState(false);
  const [submittingApproval, setSubmittingApproval] = useState(false);

  const jobOptions = useMemo<CoalescedJobOption[]>(() => {
    const seenIds = new Set<string>();
    const all: Array<{ id: string; kind: JobSummary["kind"]; label: string; status: JobStatus }> = [];
    if (job) {
      seenIds.add(job.id);
      all.push({ id: job.id, kind: job.kind, label: job.label, status: job.status });
    }
    for (const item of jobs) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        all.push({ id: item.id, kind: item.kind, label: item.label, status: item.status });
      }
    }

    const active: CoalescedJobOption[] = [];
    const terminalGroups = new Map<string, CoalescedJobOption & { baseLabel: string }>();

    for (const item of all) {
      if (isRunningOrPending(item.status)) {
        active.push({ id: item.id, label: item.label, status: item.status, mergedCount: 1 });
        continue;
      }
      const grp = terminalGroupKey(item);
      const existing = terminalGroups.get(grp.key);
      if (existing) {
        existing.mergedCount += 1;
        existing.label = grp.label;
      } else {
        terminalGroups.set(grp.key, {
          id: item.id,
          label: item.label,
          baseLabel: grp.label,
          status: item.status,
          mergedCount: 1,
        });
      }
    }

    const terminal = Array.from(terminalGroups.values()).map(({ id, label, status, mergedCount }) => ({
      id,
      label,
      status,
      mergedCount,
    }));
    return [...active, ...terminal];
  }, [job, jobs]);

  useEffect(() => {
    if (!isJobCancellableStatus(job?.status)) {
      setConfirmStopOpen(false);
    }
  }, [job?.id, job?.status]);

  useEffect(() => {
    setSubmittingInput(false);
    setSubmittingApproval(false);
  }, [job?.id, job?.pendingPrompt?.promptId, job?.status]);

  useEffect(() => {
    const nextId = job?.id ?? null;
    if (prevJobIdRef.current !== nextId) {
      prevJobIdRef.current = nextId;
      prevLineCountRef.current = 0;
      followRef.current = true;
      setFollowOutput(true);
      setUnseenLines(0);
    }
  }, [job?.id]);

  useEffect(() => {
    if (mode === "closed") {
      return;
    }
    const added = Math.max(0, totalLines - prevLineCountRef.current);
    prevLineCountRef.current = totalLines;

    const el = boxRef.current;
    if (!el) {
      return;
    }
    if (followRef.current) {
      el.scrollTop = el.scrollHeight;
    } else if (added > 0) {
      setUnseenLines((c) => c + added);
    }
  }, [mode, totalLines, job?.status]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const start = dragStartRef.current;
      if (!start) {
        return;
      }
      const maxH = Math.max(280, Math.round(window.innerHeight * 0.72));
      const next = Math.min(maxH, Math.max(240, start.height + (start.y - e.clientY)));
      setFloatingHeight(next);
    };
    const onUp = () => {
      dragStartRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  const jumpToBottom = () => {
    followRef.current = true;
    setFollowOutput(true);
    setUnseenLines(0);
    const el = boxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  };

  const toggleFollow = () => {
    if (followOutput) {
      followRef.current = false;
      setFollowOutput(false);
    } else {
      jumpToBottom();
    }
  };

  const isTrainJob = job ? isTrainJobKind(job.kind) : false;
  const trainProgress = isTrainJob ? getTrainingProgress(job) : null;
  const trainStep = trainProgress?.step ?? 0;
  const trainTotalSteps = trainProgress?.totalSteps ?? 0;
  const trainPercent = trainTotalSteps > 0 ? Math.min(100, Math.max(0, (trainStep / trainTotalSteps) * 100)) : 0;

  const stopTitle =
    job?.kind === "colabAttachTrain"
      ? t("terminal.stopTitle.attach")
      : isTrainJob
        ? t("terminal.stopTitle.train")
        : t("terminal.stopTitle.task");

  const stopDescription =
    job?.kind === "colabAttachTrain"
      ? t("terminal.stopDesc.attach")
      : isTrainJob
        ? t("terminal.stopDesc.train")
        : t("terminal.stopDesc.task", { label: job?.label ?? "" });

  return (
    <div
      role="region"
      aria-label={t("terminal.title")}
      hidden={mode === "closed"}
      inert={mode === "closed"}
      style={displayMode === "floating" ? { height: `${floatingHeight}px` } : undefined}
      className={cn(
        "surface-glass motion-presence flex flex-col overflow-hidden rounded-2xl border shadow-[var(--shadow-overlay)]",
        displayMode === "floating"
          ? "fixed right-3 sm:right-4 bottom-9 z-40 w-[min(780px,calc(100vw-24px))]"
          : "fixed left-3 right-3 sm:left-5 sm:right-5 top-14 bottom-9 z-40",
      )}
    >
      {displayMode === "floating" ? (
        <div
          onPointerDown={(e) => {
            dragStartRef.current = { y: e.clientY, height: floatingHeight };
          }}
          className="h-1.5 w-full shrink-0 cursor-ns-resize bg-transparent hover:bg-[var(--geist-blue)]/35 transition-colors"
        />
      ) : null}

      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3">
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
          <span className="text-xs font-semibold shrink-0">{t("terminal.title")}</span>
          {jobOptions.length > 0 ? (
            <div className="w-64 min-w-0">
              <Select value={job?.id ?? jobOptions[0]?.id ?? ""} onValueChange={onSelectJob}>
                <SelectTrigger className="h-7 text-[11px]">
                  <SelectValue placeholder={t("terminal.selectJob")} />
                </SelectTrigger>
                <SelectContent>
                  {jobOptions.map((opt) => {
                    const statusKey = activeStatusLabelKey(opt.status);
                    const attention = opt.status === "waitingInput" || opt.status === "awaitingApproval";
                    return (
                      <SelectItem key={opt.id} value={opt.id}>
                        <span className="terminal-job-option">
                          {isRunningOrPending(opt.status) ? (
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
                            <span className="terminal-job-option__count tabular-mono">×{opt.mergedCount}</span>
                          ) : null}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {job ? missing ? <Badge variant="amber">{t("job.status.unknown")}</Badge> : <JobStatusBadge status={job.status} /> : null}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <ActionTip text={followOutput ? t("terminal.followOn") : t("terminal.followPaused")}>
            <Button size="sm" variant={followOutput ? "secondary" : "outline"} onClick={toggleFollow}>
              {followOutput ? <Play className="h-3 w-3 text-[var(--geist-green)]" /> : <Pause className="h-3 w-3 text-[var(--geist-amber)]" />}
              {followOutput ? t("terminal.followOn") : t("terminal.followPaused")}
            </Button>
          </ActionTip>

          <Button size="sm" variant={wrapLines ? "secondary" : "ghost"} onClick={() => setWrapLines((w) => !w)}>
            <WrapText className="h-3 w-3" />
            {wrapLines ? t("terminal.wrapOn") : t("terminal.wrapOff")}
          </Button>

          {job && lines.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => onCopy(lines.join("\n"))}>
              <Copy className="h-3 w-3" />
              {t("terminal.copyLog")}
            </Button>
          ) : null}

          {isJobCancellableStatus(job?.status) && !missing ? (
            <Button size="sm" variant="destructive" onClick={() => setConfirmStopOpen(true)}>
              <Square className="h-3 w-3" />
              {isTrainJob ? t("terminal.abortTrain") : t("terminal.stopTask")}
            </Button>
          ) : null}

          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={mode === "expanded" ? t("terminal.restore") : t("terminal.expand")}
            onClick={() => onModeChange(mode === "expanded" ? "floating" : "expanded")}
          >
            {mode === "expanded" ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </Button>

          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("terminal.minimize")}
            onClick={() => onModeChange("closed")}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div role="status" aria-live="polite">
        {reconnecting || missing ? (
          <div className="border-b border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-1.5 text-[11px] text-[var(--geist-amber)]">
            {t(missing ? "terminal.jobMissing" : "terminal.reconnecting")}
          </div>
        ) : null}
      </div>

      {job && !missing && job.status === "awaitingApproval" && onApprove ? (
        <div
          role="region"
          aria-label={t("job.status.awaitingApproval")}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0 text-[var(--fg-primary)]">
            <ShieldAlert className="h-3.5 w-3.5 text-[var(--geist-amber)] shrink-0" />
            <span className="truncate">{t("terminal.approvalPrompt")}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="primary"
              disabled={submittingApproval}
              onClick={() => {
                setSubmittingApproval(true);
                void Promise.resolve(onApprove(job.id, true)).finally(() => setSubmittingApproval(false));
              }}
            >
              <Check className="h-3 w-3" />
              {t("terminal.approveJob")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={submittingApproval}
              onClick={() => {
                setSubmittingApproval(true);
                void Promise.resolve(onApprove(job.id, false, "Rejected in terminal")).finally(() =>
                  setSubmittingApproval(false),
                );
              }}
            >
              <X className="h-3 w-3" />
              {t("terminal.rejectJob")}
            </Button>
          </div>
        </div>
      ) : null}

      {job && !missing && (job.status === "waitingInput" || (isJobActiveStatus(job.status) && Boolean(job.pendingPrompt))) ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0 text-[var(--fg-primary)]">
            <KeyRound className="h-3.5 w-3.5 text-[var(--geist-amber)] shrink-0" />
            <span className="truncate">{job.pendingPrompt?.prompt || t("terminal.authPromptFallback")}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {job.pendingPrompt?.url ? (
              <Button size="sm" variant="secondary" onClick={() => void openExternalUrl(job.pendingPrompt?.url ?? "")}>
                <ExternalLink className="h-3 w-3" />
                {t("terminal.openAuthPage")}
              </Button>
            ) : null}
            {onSubmitInput ? (
              <Button
                size="sm"
                variant="primary"
                disabled={submittingInput}
                onClick={() => {
                  setSubmittingInput(true);
                  void Promise.resolve(onSubmitInput(job.id, "\n", job.pendingPrompt?.promptId ?? "")).finally(() =>
                    setSubmittingInput(false),
                  );
                }}
              >
                {t("terminal.continueAfterAuth")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {job?.error && job.status !== "cancelled" ? (
        <div className="border-b border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)] px-3 py-1.5 text-[11px] text-[var(--geist-red)] shrink-0">
          {job.error}
        </div>
      ) : null}

      {trainProgress ? (
        <div className="space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 tabular-mono">
              {trainProgress.epoch !== undefined ? (
                <Badge variant="blue">
                  Epoch {trainProgress.epoch}
                  {trainProgress.totalEpochs ? `/${trainProgress.totalEpochs}` : ""}
                </Badge>
              ) : null}
              <span className="font-medium text-[var(--fg-primary)]">
                {t("terminal.stepsProgress", {
                  current: trainStep,
                  total: trainTotalSteps > 0 ? ` / ${trainTotalSteps}` : "",
                  pct: trainTotalSteps > 0 ? ` (${trainPercent.toFixed(1)}%)` : "",
                })}
              </span>
              {trainProgress.resumed ? (
                <Badge variant="outline">{t("terminal.resumeBadge", { step: trainProgress.resumeBaseStep })}</Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 tabular-mono text-[var(--fg-secondary)]">
              {trainProgress.secPerIt !== undefined ? <span>{trainProgress.secPerIt.toFixed(2)}s/it</span> : null}
              {trainProgress.loss !== undefined ? <span>loss {trainProgress.loss.toFixed(4)}</span> : null}
              {trainProgress.etaSeconds !== undefined ? (
                <span>{t("terminal.etaRemaining", { eta: formatEta(trainProgress.etaSeconds) })}</span>
              ) : null}
            </div>
          </div>
          {trainTotalSteps > 0 ? (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-hairline)]">
              <div
                className="h-full rounded-full bg-[var(--geist-blue)] transition-[width] duration-300"
                style={{ width: `${trainPercent.toFixed(1)}%` }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="relative flex-1 min-h-0 bg-[var(--bg-app)]">
        <div
          ref={boxRef}
          onWheel={(e) => {
            if (e.deltaY < 0 && followRef.current) {
              followRef.current = false;
              setFollowOutput(false);
            }
          }}
          onScroll={() => {
            const el = boxRef.current;
            if (!el) return;
            const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (dist > 28 && followRef.current) {
              followRef.current = false;
              setFollowOutput(false);
            } else if (dist <= 10 && !followRef.current) {
              followRef.current = true;
              setFollowOutput(true);
              setUnseenLines(0);
            }
          }}
          className={cn(
            "terminal-output h-full overflow-y-auto p-3 text-[var(--fg-secondary)] select-text",
            !wrapLines && "overflow-x-auto",
          )}
        >
          {!job ? (
            <div className="flex h-full items-center justify-center text-xs text-[var(--fg-muted)]">
              {t("terminal.emptyJobs")}
            </div>
          ) : lines.length === 0 ? (
            <span className="text-[var(--fg-muted)]">{t("terminal.waitingOutput")}</span>
          ) : (
            lines.map((line, index) => (
              <div
                key={`${job.id}-${totalLines - lines.length + index}`}
                className={cn("terminal-log-line", wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre")}
              >
                {line}
              </div>
            ))
          )}
        </div>

        {!followOutput && job ? (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute right-4 bottom-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-1 text-[11px] font-medium text-[var(--fg-primary)] shadow-lg backdrop-blur-sm hover:border-[var(--geist-blue)] cursor-pointer"
          >
            <ArrowDown className="h-3 w-3 text-[var(--geist-blue)]" />
            <span>{t("terminal.jumpToBottom")}</span>
            {unseenLines > 0 ? (
              <Badge variant="blue">{t("terminal.newLines", { count: unseenLines })}</Badge>
            ) : null}
          </button>
        ) : null}
      </div>

      {job ? (
        <ConfirmDialog
          open={confirmStopOpen}
          onOpenChange={setConfirmStopOpen}
          title={stopTitle}
          description={stopDescription}
          confirmLabel={isTrainJob ? t("terminal.stopConfirmTrain") : t("terminal.stopConfirmTask")}
          variant="destructive"
          onConfirm={() => onCancel(job.id)}
        />
      ) : null}
    </div>
  );
}
