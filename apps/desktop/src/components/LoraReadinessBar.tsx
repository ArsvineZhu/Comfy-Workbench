import { AlertCircle, CheckCircle2, Loader2, RefreshCw, TerminalSquare } from "lucide-react";
import type { ColabReadinessReport } from "@comfy-workbench/protocol";
import { Button } from "@/components/ui/button";
import { ActionTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { formatEta } from "@/lib/utils";

interface LoraReadinessBarProps {
  readiness: ColabReadinessReport | null;
  loading: boolean;
  jobRunning: boolean;
  onRefresh: () => void;
  onAttachTrain: (session: string) => void;
}

interface CheckItem {
  id: string;
  label: string;
  value: string;
  ready: boolean;
  title?: string;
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
  const pct =
    progress?.totalSteps && progress.totalSteps > 0 && progress.step !== undefined
      ? Math.round((progress.step / progress.totalSteps) * 100)
      : null;
  const liveParts: string[] = [];
  if (progress) {
    liveParts.push(
      `E${progress.epoch ?? "?"}${progress.totalEpochs ? `/${progress.totalEpochs}` : ""}`,
    );
    if (progress.totalSteps && progress.totalSteps > 0) {
      liveParts.push(
        `${progress.step ?? 0}/${progress.totalSteps}${pct !== null ? ` (${pct}%)` : ""}`,
      );
    }
    if (progress.secPerIt !== undefined) {
      liveParts.push(`${progress.secPerIt.toFixed(2)}s/it`);
    }
    if (progress.etaSeconds !== undefined) {
      liveParts.push(t("loraReadiness.eta", { eta: formatEta(progress.etaSeconds) }));
    }
  }

  const checks: CheckItem[] = [];
  if (readiness) {
    checks.push({
      id: "auth",
      label: t("loraReadiness.authLabel"),
      value: authOk ? t("loraReadiness.authOk") : t("loraReadiness.authMissing"),
      ready: authOk,
    });
    checks.push({
      id: "dataset",
      label: t("loraReadiness.datasetLabel"),
      value: datasetValue,
      ready: activeCount > 0,
    });
    if (readiness.sessionAvailable) {
      checks.push({
        id: "drive",
        label: t("loraReadiness.driveLabel"),
        value: readiness.driveMounted ? t("loraReadiness.driveMounted") : t("loraReadiness.drivePending"),
        ready: readiness.driveMounted,
      });
      checks.push({
        id: "env",
        label: t("loraReadiness.envLabel"),
        value:
          readiness.venvReady && readiness.sdScriptsReady
            ? t("loraReadiness.envReady")
            : t("loraReadiness.envPending"),
        ready: readiness.venvReady && readiness.sdScriptsReady,
      });
      checks.push({
        id: "model",
        label: t("loraReadiness.modelLabel"),
        value: readiness.baseModelReady ? t("loraReadiness.modelCached") : t("loraReadiness.modelAuto"),
        ready: readiness.baseModelReady,
        title: readiness.baseModelPath || readiness.baseModel,
      });
      if (readiness.gpuName) {
        checks.push({
          id: "gpu",
          label: t("loraReadiness.gpuLabel"),
          value: t("loraReadiness.vramFree", {
            gpu: readiness.gpuName,
            gb: (readiness.vramFreeMib / 1024).toFixed(1),
          }),
          ready: true,
        });
      }
      if (readiness.comfyRunning) {
        checks.push({
          id: "comfy",
          label: t("loraReadiness.comfyLabel"),
          value: t("loraReadiness.comfyYield"),
          ready: true,
        });
      }
    } else {
      checks.push({
        id: "runtime",
        label: t("loraReadiness.runtimeLabel"),
        value: readiness.sessionName
          ? t("loraReadiness.sessionLabel", { session: readiness.sessionName })
          : t("loraReadiness.autoGpu"),
        ready: false,
      });
    }
  }

  const detailText = readiness?.detail?.trim();

  return (
    <div className="lora-readiness">
      {readiness?.trainRunning && readiness.sessionName ? (
        <div className="lora-readiness__live">
          <div className="lora-readiness__live-meta">
            <div className="lora-readiness__live-title">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--geist-blue)] shrink-0" />
              <span>{t("loraReadiness.liveBannerTitle", { session: readiness.sessionName })}</span>
            </div>
            {liveParts.length > 0 ? (
              <div className="lora-readiness__live-stats tabular-mono">{liveParts.join(" · ")}</div>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <ActionTip text={t("loraReadiness.attachTrainTip")}>
              <Button
                size="sm"
                variant="primary"
                disabled={jobRunning}
                onClick={() => readiness.sessionName && onAttachTrain(readiness.sessionName)}
              >
                <TerminalSquare className="h-3.5 w-3.5" />
                {t("loraReadiness.attachTrain")}
              </Button>
            </ActionTip>
            <ActionTip text={t("loraReadiness.refreshTip")}>
              <Button size="sm" variant="ghost" disabled={loading} onClick={onRefresh}>
                <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
                {t("common.refresh")}
              </Button>
            </ActionTip>
          </div>
        </div>
      ) : null}

      <div className="lora-readiness__bar">
        {readiness === null ? (
          <span className="text-[11px] text-[var(--fg-muted)]">{t("loraReadiness.checking")}</span>
        ) : (
          <div className="lora-readiness__checks">
            {checks.map((item) => (
              <span
                key={item.id}
                title={item.title}
                className="lora-readiness__item"
                data-ready={item.ready}
              >
                {item.ready ? (
                  <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--geist-green)]" />
                ) : (
                  <AlertCircle className="h-3 w-3 shrink-0 text-[var(--geist-amber)]" />
                )}
                <span className="lora-readiness__item-label">{item.label}:</span>
                <span className="lora-readiness__item-val">{item.value}</span>
              </span>
            ))}
          </div>
        )}

        {!(readiness?.trainRunning && readiness.sessionName) ? (
          <ActionTip text={t("loraReadiness.refreshTip")}>
            <Button size="sm" variant="ghost" disabled={loading} onClick={onRefresh}>
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </ActionTip>
        ) : null}
      </div>

      {detailText ? <div className="text-[11px] text-[var(--fg-muted)]">{detailText}</div> : null}
    </div>
  );
}
