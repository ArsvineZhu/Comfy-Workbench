import { RefreshCw, TerminalSquare } from "lucide-react";
import type { LoraColabReadiness } from "@/api/types";
import { Badge } from "@/components/ui/badge";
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

  return (
    <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {readiness === null ? (
            <Badge variant="outline">{t("loraReadiness.checking")}</Badge>
          ) : (
            <>
              <Badge variant={authOk ? "green" : "amber"}>
                {authOk ? t("loraReadiness.authOk") : t("loraReadiness.authMissing")}
              </Badge>
              <Badge variant={localPrepared > 0 ? "green" : localRaw > 0 ? "outline" : "amber"}>
                {localPrepared > 0
                  ? t("loraReadiness.preparedCount", { count: localPrepared })
                  : localRaw > 0
                    ? t("loraReadiness.rawCount", { count: localRaw })
                    : t("loraReadiness.needImages")}
              </Badge>
            </>
          )}
          {remote ? (
            <>
              <Badge variant={remote.driveMounted ? "green" : "amber"}>
                {remote.driveMounted ? t("loraReadiness.driveMounted") : t("loraReadiness.drivePending")}
              </Badge>
              <Badge variant={remote.venvReady && remote.sdScriptsReady ? "green" : "outline"}>
                {remote.venvReady && remote.sdScriptsReady ? t("loraReadiness.envReady") : t("loraReadiness.envPending")}
              </Badge>
              <Badge variant={remote.baseModelReady ? "green" : "outline"}>
                {remote.baseModelReady ? t("loraReadiness.modelCached") : t("loraReadiness.modelAuto")}
              </Badge>
              {remote.gpuName ? (
                <Badge variant="outline">
                  {t("loraReadiness.vramFree", { gpu: remote.gpuName, gb: (remote.vramFreeMiB / 1024).toFixed(1) })}
                </Badge>
              ) : null}
              {remote.comfyRunning ? <Badge variant="outline">{t("loraReadiness.comfyYield")}</Badge> : null}
              {remote.trainRunning ? (
                <Badge variant="blue">
                  {remote.trainProgress
                    ? `Epoch ${remote.trainProgress.currentEpoch ?? "?"}${
                        remote.trainProgress.totalEpochs ? `/${remote.trainProgress.totalEpochs}` : ""
                      }${
                        remote.trainProgress.totalSteps > 0
                          ? ` · ${remote.trainProgress.cumulativeStep}/${remote.trainProgress.totalSteps}`
                          : ""
                      }`
                    : t("loraReadiness.remoteTraining")}
                </Badge>
              ) : null}
              {remote.trainRunning &&
              remote.trainProgress?.etaSeconds !== null &&
              remote.trainProgress?.etaSeconds !== undefined ? (
                <Badge variant="outline">
                  {t("loraReadiness.eta", { eta: formatEta(remote.trainProgress.etaSeconds) })}
                </Badge>
              ) : null}
              {remote.trainTargetEpochs ? (
                <Badge variant="outline">
                  {t("loraReadiness.targetPlan", {
                    steps: remote.trainTargetSteps ? `${remote.trainTargetSteps} / ` : "",
                    epochs: remote.trainTargetEpochs,
                  })}
                </Badge>
              ) : null}
            </>
          ) : (
            <Badge variant="outline">
              {readiness?.session
                ? t("loraReadiness.sessionLabel", { session: readiness.session })
                : t("loraReadiness.autoGpu")}
            </Badge>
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
