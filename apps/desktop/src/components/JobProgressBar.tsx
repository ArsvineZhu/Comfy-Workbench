import { getTrainingProgress, isTrainJobKind, type JobSnapshot } from "@/api/system";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/i18n";
import { formatEta } from "@/lib/trainProgress";
import { formatBytes } from "@/lib/utils";

function percentOf(done: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (done / total) * 100));
}

function MeterBar({ percent }: { percent: number }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-hairline)]">
      <div
        className="h-full rounded-full bg-[var(--geist-blue)] transition-[width] duration-300"
        style={{ width: `${percent.toFixed(1)}%` }}
      />
    </div>
  );
}

export function JobProgressBar({ job }: { job: JobSnapshot }) {
  const { t } = useI18n();
  const progress = job.progress;
  if (!progress) {
    return null;
  }

  if (isTrainJobKind(job.kind) && progress.kind === "trainingMetrics") {
    const trainProgress = getTrainingProgress(job);
    if (!trainProgress) {
      return null;
    }
    const trainStep = trainProgress.step ?? 0;
    const trainTotalSteps = trainProgress.totalSteps ?? 0;
    const trainPercent = percentOf(trainStep, trainTotalSteps);
    return (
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
        {trainTotalSteps > 0 ? <MeterBar percent={trainPercent} /> : null}
      </div>
    );
  }

  if (progress.kind === "loraTag") {
    const pct = percentOf(progress.current, progress.total);
    const backendKey =
      progress.backend === "cloud"
        ? "terminal.backend.cloud"
        : progress.backend === "local"
          ? "terminal.backend.local"
          : "terminal.backend.auto";
    return (
      <div className="space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 tabular-mono">
            <Badge variant={progress.backend === "cloud" ? "blue" : "outline"}>{t(backendKey)}</Badge>
            <span className="font-medium text-[var(--fg-primary)]">
              {t("terminal.progress.loraTag", { current: progress.current, total: progress.total })}
              {progress.total > 0 ? ` (${pct.toFixed(0)}%)` : ""}
            </span>
          </div>
          <span className="tabular-mono text-[var(--fg-secondary)]">
            {t("terminal.progress.loraTagStats", {
              added: progress.newlyTagged,
              cached: progress.cachedHits,
              failed: progress.failed,
            })}
          </span>
        </div>
        {progress.total > 0 ? <MeterBar percent={pct} /> : null}
      </div>
    );
  }

  if (progress.kind === "nsfwScan") {
    const pct = percentOf(progress.current, progress.total);
    return (
      <div className="space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] shrink-0">
        <div className="flex items-center justify-between gap-2 tabular-mono">
          <span className="font-medium text-[var(--fg-primary)]">
            {t("terminal.progress.nsfwScan", { current: progress.current, total: progress.total })}
          </span>
          {progress.total > 0 ? <span className="text-[var(--fg-secondary)]">{pct.toFixed(0)}%</span> : null}
        </div>
        {progress.total > 0 ? <MeterBar percent={pct} /> : null}
      </div>
    );
  }

  if (progress.kind === "watermarkScan") {
    const done = progress.scanned + progress.failed;
    const pct = percentOf(done, progress.total);
    return (
      <div className="space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] shrink-0">
        <div className="flex items-center justify-between gap-2 tabular-mono">
          <span className="font-medium text-[var(--fg-primary)]">
            {t("terminal.progress.watermarkScan", { scanned: progress.scanned, total: progress.total })}
          </span>
          <span className="text-[var(--fg-secondary)]">
            {progress.failed > 0 ? t("terminal.progress.watermarkFailed", { failed: progress.failed }) : `${pct.toFixed(0)}%`}
          </span>
        </div>
        {progress.total > 0 ? <MeterBar percent={pct} /> : null}
      </div>
    );
  }

  if (progress.kind === "modelDownload") {
    const total = progress.totalBytes ?? 0;
    const pct = percentOf(progress.downloadedBytes, total);
    return (
      <div className="space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] shrink-0">
        <div className="flex items-center justify-between gap-2 tabular-mono">
          <span className="font-medium text-[var(--fg-primary)]">
            {t("terminal.progress.modelDownload", {
              downloaded: formatBytes(progress.downloadedBytes),
              total: total > 0 ? ` / ${formatBytes(total)}` : "",
            })}
          </span>
          {total > 0 ? <span className="text-[var(--fg-secondary)]">{pct.toFixed(1)}%</span> : null}
        </div>
        {total > 0 ? <MeterBar percent={pct} /> : null}
      </div>
    );
  }

  if (progress.kind === "trainingStage") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] shrink-0">
        <span className="font-medium text-[var(--fg-primary)]">
          {t("terminal.progress.trainingStage", { stage: progress.stage })}
        </span>
        {progress.session ? <Badge variant="blue">{progress.session}</Badge> : null}
      </div>
    );
  }

  return null;
}
