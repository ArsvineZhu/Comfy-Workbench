import type { JobProgress, JobStatus, JobView } from "@comfy-workbench/protocol";
import { isMessageKey, useI18n } from "@/infra/i18n";
import { cn, formatEta } from "./utils";

export function JobProgressBar({
  job,
  progress: progressProp,
  status: statusProp,
  className,
}: {
  readonly job?: JobView | null;
  readonly progress?: JobProgress | null;
  readonly status?: JobStatus;
  readonly className?: string;
}) {
  const progress = progressProp ?? job?.progress;
  const status = statusProp ?? job?.status ?? "running";
  const { t } = useI18n();
  const rawFraction =
    progress && progress.total > 0
      ? Math.min(1, Math.max(0, progress.step / progress.total))
      : status === "succeeded"
        ? 1
        : 0;
  const pct = Math.round(rawFraction * 100);
  const etaText = formatEta(progress?.etaSeconds);
  const statusKey = status === "interrupted" ? "run.state.interrupted" : `job.status.${status}`;

  return (
    <div className={cn("w-full space-y-1", className)}>
      <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--fg-secondary)]">
        <span className="truncate">
          {progress?.message ||
            progress?.phase ||
            (isMessageKey(statusKey) ? t(statusKey) : status)}
        </span>
        <span className="tabular-mono shrink-0 text-[var(--fg-muted)]">
          {progress && progress.total > 0
            ? `${progress.step}/${progress.total} (${pct}%)`
            : `${pct}%`}
          {etaText ? ` · ${t("status.eta", { eta: etaText })}` : ""}
        </span>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]"
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            status === "failed"
              ? "bg-[var(--geist-red)]"
              : status === "succeeded"
                ? "bg-[var(--geist-green)]"
                : "bg-[var(--accent)]",
          )}
          style={{ width: `${Math.max(status === "running" ? 4 : 0, pct)}%` }}
        />
      </div>
    </div>
  );
}
