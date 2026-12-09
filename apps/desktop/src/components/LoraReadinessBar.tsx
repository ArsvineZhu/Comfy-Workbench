import { RefreshCw, TerminalSquare } from "lucide-react";
import type { LoraColabReadiness } from "@/api/lora";
import { MetricTile } from "@/components/MetricTile";
import { Button } from "@/components/ui/button";
import { ActionTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { formatEta } from "@/lib/trainProgress";

interface LoraReadinessBarProps {
  readiness: LoraColabReadiness | null;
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
  const remote = readiness?.remote;
  const authOk = readiness?.preflight.googleAuth.authenticated ?? false;
  const localPrepared = readiness?.local.preparedCount ?? 0;
  const localRaw = readiness?.local.rawCount ?? 0;
  const datasetValue =
    localPrepared > 0
      ? t("loraReadiness.preparedCount", { count: localPrepared })
      : localRaw > 0
        ? t("loraReadiness.rawCount", { count: localRaw })
        : t("loraReadiness.needImages");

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
                tone={localPrepared > 0 ? "green" : localRaw > 0 ? "default" : "amber"}
              />
            </>
          )}
          {remote ? (
            <>
              <MetricTile
                label={t("loraReadiness.driveLabel")}
                value={remote.driveMounted ? t("loraReadiness.driveMounted") : t("loraReadiness.drivePending")}
                tone={remote.driveMounted ? "green" : "amber"}
              />
              <MetricTile
                label={t("loraReadiness.envLabel")}
                value={
                  remote.venvReady && remote.sdScriptsReady
                    ? t("loraReadiness.envReady")
                    : t("loraReadiness.envPending")
                }
                tone={remote.venvReady && remote.sdScriptsReady ? "green" : "default"}
              />
              <MetricTile
                label={t("loraReadiness.modelLabel")}
                value={remote.baseModelReady ? t("loraReadiness.modelCached") : t("loraReadiness.modelAuto")}
                tone={remote.baseModelReady ? "green" : "default"}
                title={remote.baseModelPath || undefined}
              />
              {remote.gpuName ? (
                <MetricTile
                  label={t("loraReadiness.gpuLabel")}
                  value={t("loraReadiness.vramFree", {
                    gpu: remote.gpuName,
                    gb: (remote.vramFreeMiB / 1024).toFixed(1),
                  })}
                  hint={remote.vramTotalMiB > 0 ? `${(remote.vramTotalMiB / 1024).toFixed(0)}G` : undefined}
                />
              ) : null}
              {remote.comfyRunning ? (
                <MetricTile label={t("loraReadiness.comfyLabel")} value={t("loraReadiness.comfyYield")} />
              ) : null}
              {remote.trainRunning ? (
                <MetricTile
                  label={t("loraReadiness.remoteTraining")}
                  tone="blue"
                  value={
                    remote.trainProgress
                      ? `E${remote.trainProgress.currentEpoch ?? "?"}${
                          remote.trainProgress.totalEpochs ? `/${remote.trainProgress.totalEpochs}` : ""
                        }${
                          remote.trainProgress.totalSteps > 0
                            ? ` · ${remote.trainProgress.cumulativeStep}/${remote.trainProgress.totalSteps}`
                            : ""
                        }`
                      : t("loraReadiness.remoteTraining")
                  }
                  hint={
                    remote.trainProgress?.etaSeconds != null
                      ? t("loraReadiness.eta", { eta: formatEta(remote.trainProgress.etaSeconds) })
                      : undefined
                  }
                />
              ) : null}
              {remote.trainTargetEpochs ? (
                <MetricTile
                  label={t("loraReadiness.targetPlanLabel")}
                  value={t("loraReadiness.targetPlan", {
                    steps: remote.trainTargetSteps ? `${remote.trainTargetSteps} / ` : "",
                    epochs: remote.trainTargetEpochs,
                  })}
                />
              ) : null}
            </>
          ) : (
            <MetricTile
              label={t("loraReadiness.runtimeLabel")}
              value={
                readiness?.session
                  ? t("loraReadiness.sessionLabel", { session: readiness.session })
                  : t("loraReadiness.autoGpu")
              }
            />
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {remote?.trainRunning && readiness?.session ? (
            <ActionTip text={t("loraReadiness.attachTrainTip")}>
              <Button
                size="sm"
                variant="primary"
                disabled={jobRunning}
                onClick={() => readiness.session && onAttachTrain(readiness.session)}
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

      {readiness?.probeError ? <div className="text-[11px] text-[var(--fg-muted)]">{readiness.probeError}</div> : null}
    </div>
  );
}
