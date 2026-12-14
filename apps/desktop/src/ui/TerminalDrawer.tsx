import { useEffect, useMemo, useRef, useState } from "react";
import type { JobOutputLine, JobView } from "@comfy-workbench/protocol";
import { Copy, Maximize2, Minimize2, Square, Terminal, WrapText, X } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { liveJobStreamStore, useLiveJobOutputs, useOpMutation, useOpQuery } from "@/infra/query";
import { Button } from "./button";
import { InteractivePromptBanner } from "./InteractivePromptBanner";
import { JobProgressBar } from "./JobProgressBar";
import { JobStatusBadge } from "./JobStatusBadge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";
import { cn, copyToClipboard } from "./utils";

const EMPTY_JOBS: readonly JobView[] = [];
const EMPTY_OUTPUT_LINES: readonly JobOutputLine[] = [];

export interface TerminalDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly selectedJobId?: string | null;
  readonly onSelectJobId?: (jobId: string) => void;
}

function isActiveJob(job: JobView): boolean {
  return job.status === "running" || job.status === "waitingInput" || job.status === "awaitingApproval" || job.status === "queued";
}

export function TerminalDrawer({ open, onOpenChange, selectedJobId, onSelectJobId }: TerminalDrawerProps) {
  const { t } = useI18n();
  const [internalJobId, setInternalJobId] = useState<string>("");
  const [expanded, setExpanded] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);
  const [followTail, setFollowTail] = useState(true);
  const logRef = useRef<HTMLDivElement | null>(null);

  const jobsQuery = useOpQuery("job.list", { limit: 40 }, { enabled: open });
  const jobs = jobsQuery.data ?? EMPTY_JOBS;

  const activeJobId = useMemo(() => {
    if (selectedJobId && jobs.some((j) => j.id === selectedJobId)) return selectedJobId;
    if (internalJobId && jobs.some((j) => j.id === internalJobId)) return internalJobId;
    return jobs.find(isActiveJob)?.id ?? jobs[0]?.id ?? "";
  }, [internalJobId, jobs, selectedJobId]);

  const currentJob = jobs.find((j) => j.id === activeJobId) ?? null;
  const initialOutputQuery = useOpQuery("job.output", { id: activeJobId, limit: 400 }, { enabled: Boolean(open && activeJobId) });

  useEffect(() => {
    if (activeJobId && initialOutputQuery.data?.length) {
      liveJobStreamStore.seedOutputs(activeJobId, initialOutputQuery.data);
    }
  }, [activeJobId, initialOutputQuery.data]);

  const liveLines = useLiveJobOutputs(activeJobId);
  const lines = liveLines.length > 0 ? liveLines : (initialOutputQuery.data ?? EMPTY_OUTPUT_LINES);
  const lineCount = lines.length;

  useEffect(() => {
    if (open && followTail && lineCount > 0 && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [followTail, lineCount, open]);

  const cancelMut = useOpMutation("job.cancel", { invalidateDomains: ["jobs"] });
  if (!open) return null;

  const handleSelectJob = (nextId: string) => {
    setInternalJobId(nextId);
    onSelectJobId?.(nextId);
  };

  return (
    <section aria-label={t("terminal.title")} data-testid="terminal-drawer" className={cn("terminal-drawer", expanded && "terminal-drawer--expanded")}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--fg-secondary)]" />
          <span className="text-xs font-semibold">{t("terminal.title")}</span>
          {jobs.length > 0 ? (
            <div className="w-56">
              <Select value={activeJobId} onValueChange={handleSelectJob}>
                <SelectTrigger aria-label={t("terminal.selectJob")} className="h-7 text-[11px]">
                  <SelectValue placeholder={t("terminal.selectJob")} />
                </SelectTrigger>
                <SelectContent>{jobs.map((job) => <SelectItem key={job.id} value={job.id}>{job.label || job.kind}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          ) : null}
          {currentJob ? <JobStatusBadge status={currentJob.status} /> : null}
        </div>

        <div className="flex items-center gap-1">
          <Button size="sm" variant={followTail ? "secondary" : "ghost"} onClick={() => setFollowTail((v) => !v)}>
            {t(followTail ? "terminal.followOn" : "terminal.followPaused")}
          </Button>
          <Button size="icon-sm" variant={wrapLines ? "secondary" : "ghost"} aria-label={t(wrapLines ? "terminal.wrapOn" : "terminal.wrapOff")} onClick={() => setWrapLines((v) => !v)}>
            <WrapText className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={t("terminal.copyLog")} onClick={() => void copyToClipboard(lines.map((l) => l.line).join("\n"))}>
            <Copy className="h-3.5 w-3.5" />
          </Button>
          {currentJob && isActiveJob(currentJob) ? (
            <Button size="sm" variant="destructive" disabled={cancelMut.isPending} onClick={() => cancelMut.mutate({ id: currentJob.id })}>
              <Square className="h-3 w-3" /><span>{t("terminal.stopTask")}</span>
            </Button>
          ) : null}
          <Button size="icon-sm" variant="ghost" aria-label={t(expanded ? "terminal.restore" : "terminal.expand")} onClick={() => setExpanded((v) => !v)}>
            {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={t("terminal.minimize")} onClick={() => onOpenChange(false)}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {currentJob ? (
        <div className="space-y-2 border-b border-[var(--border-hairline)] px-3 py-2">
          <JobProgressBar progress={currentJob.progress} status={currentJob.status} />
          <InteractivePromptBanner job={currentJob} />
        </div>
      ) : null}

      <div ref={logRef} className="terminal-drawer__log">
        {!currentJob ? (
          <p className="text-xs text-zinc-400">{t("terminal.emptyJobs")}</p>
        ) : lines.length === 0 ? (
          <p className="text-xs text-zinc-400">{t("terminal.waitingOutput")}</p>
        ) : (
          lines.map((entry) => (
            <div key={`${entry.seq}-${entry.at}`} className={cn(wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre", entry.stream === "stderr" ? "text-amber-300" : "text-zinc-200")}>
              {entry.line}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
