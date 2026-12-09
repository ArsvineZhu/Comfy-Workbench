import { RefreshCw, TerminalSquare } from "lucide-react";
import type { ColabReadinessReport } from "@/api/lora";
import { MetricTile } from "@/components/MetricTile";
import { Button } from "@/components/ui/button";
import { ActionTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { formatEta } from "@/lib/trainProgress";

interface LoraReadinessBarProps {
  readiness: ColabReadinessReport | null;
  loading: boolean;
  jobRunning: boolean;
  onRefresh: () => void;
  onAttachTrain: (session: string) => void;
}

export function LoraReadinessBar({
  readiness,
  loading,
  jobRunning,
  onRefresh,
  onAttachTrain,
}: LoraReadinessBarProps) {
  const { t } = useI18n();
  const authOk = Boolean(readiness?.authenticated || readiness?.preflight.googleAuth.authenticated);
  const activeCount = readiness?.activeItemCount ?? 0;
  const rawCount = readiness?.rawItemCount ?? 0;
  const datasetValue =
    activeCount > 0
      ? t("loraReadiness.preparedCount", { count: activeCount })
      : rawCount > 0
        ? t("loraReadiness.rawCount", { count: rawCount })
        : t("loraReadiness.needImages");
  const progress = readiness?.trainProgress;
  const progressHintParts: string[] = [];
  if (progress?.resumed) {
    progressHintParts.push(t("terminal.resumeBadge", { step: progress.resumeBaseStep }));
  }
  if (progress?.secPerIt !== undefined) {
    progressHintParts.push(`${progress.secPerIt.toFixed(2)}s/it`);
  }
  if (progress?.etaSeconds !== undefined) {
    progressHintParts.push(t("loraReadiness.eta", { eta: formatEta(progress.etaSeconds) }));
  }

  return (
    <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="lora-colab-metrics">
          {readiness === null ? (
            <MetricTile label={t("loraReadiness.authLabel")} value={t("loraReadiness.checking")} />
          ) : (
            <>
              <MetricTile
                label={t("loraReadiness.authLabel")}
                value={authOk ? t("loraReadiness.authOk") : t("loraReadiness.authMissing")}
                tone={authOk ? "green" : "amber"}
              />
              <MetricTile
                label={t("loraReadiness.datasetLabel")}
                value={datasetValue}
                tone={activeCount > 0 ? "green" : rawCount > 0 ? "default" : "amber"}
              />
              <MetricTile
                label={t("lora.config.structure")}
                value={`${readiness.preset.toUpperCase()} · ${readiness.predictionType}`}
                title={readiness.baseModel}
              />
            </>
          )}
          {readiness?.sessionAvailable ? (
            <>
              <MetricTile
                label={t("loraReadiness.driveLabel")}
                value={readiness.driveMounted ? t("loraReadiness.driveMounted") : t("loraReadiness.drivePending")}
                tone={readiness.driveMounted ? "green" : "amber"}
              />
              <MetricTile
                label={t("loraReadiness.envLabel")}
                value={
                  readiness.venvReady && readiness.sdScriptsReady
                    ? t("loraReadiness.envReady")
                    : t("loraReadiness.envPending")
                }
                tone={readiness.venvReady && readiness.sdScriptsReady ? "green" : "default"}
              />
              <MetricTile
                label={t("loraReadiness.modelLabel")}
                value={readiness.baseModelReady ? t("loraReadiness.modelCached") : t("loraReadiness.modelAuto")}
                tone={readiness.baseModelReady ? "green" : "default"}
                title={readiness.baseModelPath || readiness.baseModel}
              />
              {readiness.gpuName ? (
                <MetricTile
                  label={t("loraReadiness.gpuLabel")}
                  value={t("loraReadiness.vramFree", {
                    gpu: readiness.gpuName,
                    gb: (readiness.vramFreeMib / 1024).toFixed(1),
                  })}
                  hint={readiness.vramTotalMib > 0 ? `${(readiness.vramTotalMib / 1024).toFixed(0)}G` : undefined}
                />
              ) : null}
              {readiness.comfyRunning ? (
                <MetricTile label={t("loraReadiness.comfyLabel")} value={t("loraReadiness.comfyYield")} />
              ) : null}
              {readiness.trainRunning ? (
                <MetricTile
                  label={t("loraReadiness.remoteTraining")}
                  tone="blue"
                  value={
                    progress
                      ? `E${progress.epoch ?? "?"}${
                          progress.totalEpochs ? `/${progress.totalEpochs}` : ""
                        }${
                          progress.totalSteps && progress.totalSteps > 0
                            ? ` · ${progress.step ?? 0}/${progress.totalSteps}`
                            : ""
                        }`
                      : t("loraReadiness.remoteTraining")
                  }
                  hint={progressHintParts.length > 0 ? progressHintParts.join(" · ") : undefined}
                />
              ) : null}
            </>
          ) : (
            <MetricTile
              label={t("loraReadiness.runtimeLabel")}
              value={
                readiness?.sessionName
                  ? t("loraReadiness.sessionLabel", { session: readiness.sessionName })
                  : t("loraReadiness.autoGpu")
              }
            />
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {readiness?.trainRunning && readiness.sessionName ? (
            <ActionTip text={t("loraReadiness.attachTrainTip")}>
              <Button
                size="sm"
                variant="primary"
                disabled={jobRunning}
                onClick={() => readiness.sessionName && onAttachTrain(readiness.sessionName)}
              >
                <TerminalSquare className="h-3 w-3" />
                {t("loraReadiness.attachTrain")}
              </Button>
            </ActionTip>
          ) : null}
          <ActionTip text={t("loraReadiness.refreshTip")}>
            <Button size="sm" variant="ghost" disabled={loading} onClick={onRefresh}>
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </ActionTip>
        </div>
      </div>

      {readiness?.detail ? <div className="text-[11px] text-[var(--fg-muted)]">{readiness.detail}</div> : null}
    </div>
  );
}
