import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Copy,
  ExternalLink,
  KeyRound,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Square,
  Terminal,
  WrapText,
  X,
} from "lucide-react";
import { isJobActiveStatus, isJobCancellableStatus, isTrainJobKind, type JobSnapshot, type JobSummary } from "@/api/system";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ActionTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { openExternalUrl } from "@/lib/platform";
import { formatEta } from "@/lib/trainProgress";
import { cn } from "@/lib/utils";

export type TerminalTrayMode = "closed" | "floating" | "expanded";

interface TerminalTrayProps {
  mode: TerminalTrayMode;
  job: JobSnapshot | null;
  reconnecting: boolean;
  missing: boolean;
  jobs: JobSummary[];
  onModeChange: (mode: TerminalTrayMode) => void;
  onSelectJob: (jobId: string) => void;
  onCancel: (jobId: string) => void;
  onCopy: (text: string) => void;
  onSubmitInput?: (jobId: string, text?: string, promptId?: string) => void | Promise<void>;
}

export function TerminalTray({
  mode,
  job,
  reconnecting,
  missing,
  jobs,
  onModeChange,
  onSelectJob,
  onCancel,
  onCopy,
  onSubmitInput,
}: TerminalTrayProps) {
  const { t } = useI18n();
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

  const jobOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ id: string; label: string }> = [];
    if (job) {
      seen.add(job.id);
      list.push({ id: job.id, label: job.label });
    }
    for (const item of jobs) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        list.push({ id: item.id, label: item.label });
      }
    }
    return list;
  }, [job, jobs]);

  useEffect(() => {
    if (!isJobCancellableStatus(job?.status)) {
      setConfirmStopOpen(false);
    }
  }, [job?.id, job?.status]);

  useEffect(() => {
    setSubmittingInput(false);
  }, [job?.id, job?.pendingPromptId, job?.waitingInput]);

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
    const lineCount = job?.lines.length ?? 0;
    const added = Math.max(0, lineCount - prevLineCountRef.current);
    prevLineCountRef.current = lineCount;

    const el = boxRef.current;
    if (!el) {
      return;
    }
    if (followRef.current) {
      el.scrollTop = el.scrollHeight;
    } else if (added > 0) {
      setUnseenLines((c) => c + added);
    }
  }, [mode, job?.lines.length, job?.status]);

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
  const trainProgress = isTrainJob ? (job?.trainProgress ?? null) : null;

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
            <div className="w-52 min-w-0">
              <Select value={job?.id ?? jobOptions[0]?.id ?? ""} onValueChange={onSelectJob}>
                <SelectTrigger className="h-7 text-[11px]">
                  <SelectValue placeholder={t("terminal.selectJob")} />
                </SelectTrigger>
                <SelectContent>
                  {jobOptions.map((opt) => (
                    <SelectItem key={opt.id} value={opt.id}>
                      {opt.label}
                    </SelectItem>
                  ))}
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

          {job && job.lines.length > 0 ? (
            <Button size="sm" variant="ghost" onClick={() => onCopy(job.lines.join("\n"))}>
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

      {job && !missing && (job.status === "waitingInput" || (isJobActiveStatus(job.status) && job.waitingInput)) ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0 text-[var(--fg-primary)]">
            <KeyRound className="h-3.5 w-3.5 text-[var(--geist-amber)] shrink-0" />
            <span className="truncate">{job.inputPrompt || t("terminal.authPromptFallback")}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {job.actionUrl ? (
              <Button size="sm" variant="secondary" onClick={() => void openExternalUrl(job.actionUrl ?? "")}>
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
                  void Promise.resolve(onSubmitInput(job.id, "\n", job.pendingPromptId ?? "")).finally(() =>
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
              {trainProgress.currentEpoch !== null ? (
                <Badge variant="blue">
                  Epoch {trainProgress.currentEpoch}
                  {trainProgress.totalEpochs ? `/${trainProgress.totalEpochs}` : ""}
                </Badge>
              ) : null}
              <span className="font-medium text-[var(--fg-primary)]">
                {t("terminal.stepsProgress", {
                  current: trainProgress.cumulativeStep,
                  total: trainProgress.totalSteps > 0 ? ` / ${trainProgress.totalSteps}` : "",
                  pct: trainProgress.totalSteps > 0 ? ` (${trainProgress.percent.toFixed(1)}%)` : "",
                })}
              </span>
              {trainProgress.resumed ? (
                <Badge variant="outline">{t("terminal.resumeBadge", { step: trainProgress.resumeBaseStep })}</Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 tabular-mono text-[var(--fg-secondary)]">
              {trainProgress.secPerIt !== null ? <span>{trainProgress.secPerIt.toFixed(2)}s/it</span> : null}
              {trainProgress.avrLoss !== null ? <span>loss {trainProgress.avrLoss.toFixed(4)}</span> : null}
              {trainProgress.etaSeconds !== null ? (
                <span>{t("terminal.etaRemaining", { eta: formatEta(trainProgress.etaSeconds) })}</span>
              ) : null}
            </div>
          </div>
          {trainProgress.totalSteps > 0 ? (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-hairline)]">
              <div
                className="h-full rounded-full bg-[var(--geist-blue)] transition-[width] duration-300"
                style={{ width: `${trainProgress.percent.toFixed(1)}%` }}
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
          ) : job.lines.length === 0 ? (
            <span className="text-[var(--fg-muted)]">{t("terminal.waitingOutput")}</span>
          ) : (
            job.lines.map((line, index) => (
              <div
                key={`${job.id}-${index}`}
                className={wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre"}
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
