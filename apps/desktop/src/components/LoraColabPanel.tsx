import { useEffect, useState } from "react";
import { CloudUpload, Loader2, PackageCheck, Play, RefreshCw, Rocket, Wrench } from "lucide-react";
import type { ComfyInstance } from "@/api/compute";
import type { LoraColabReadiness, LoraPlan } from "@/api/lora";
import { type GpuPreset, isJobActiveStatus, isLoraJobKind, type JobSnapshot } from "@/api/system";
import { ActiveJobBanner } from "@/components/ActiveJobBanner";
import { LoraReadinessBar } from "@/components/LoraReadinessBar";
import { MetricTile } from "@/components/MetricTile";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ActionTip, InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { GPU_OPTIONS } from "@/lib/settings";
import "./LoraColabPanel.css";

const LATEST_CHECKPOINT_VALUE = "__latest__";

interface LoraColabPanelProps {
  preset: "lora" | "locon";
  targetSteps: number;
  gpu: GpuPreset;
  planSummary: LoraPlan | null;
  colabInstances: ComfyInstance[];
  readiness: LoraColabReadiness | null;
  readinessLoading: boolean;
  activeJob: JobSnapshot | null;
  onAutoTrain: (payload: {
    gpu?: string;
    session?: string;
    preset?: string;
    targetSteps?: number | null;
    resume?: boolean;
  }) => void;
  onAttachTrain: (session: string) => void;
  onRefreshReadiness: () => void;
  onOpenConsole: () => void;
  onTriggerAction: (
    action: "push" | "setup" | "train" | "deploy",
    payload: {
      session: string;
      preset?: string;
      targetSteps?: number | null;
      resume?: boolean;
      checkpointName?: string;
    },
  ) => void;
}

function matchesInstanceGpu(inst: ComfyInstance, gpu: GpuPreset): boolean {
  const needle = gpu.toLowerCase();
  return inst.name.toLowerCase().includes(needle) || String(inst.hardware ?? "").toLowerCase().includes(needle);
}

export function LoraColabPanel({
  preset,
  targetSteps,
  gpu,
  planSummary,
  colabInstances,
  readiness,
  readinessLoading,
  activeJob,
  onAutoTrain,
  onAttachTrain,
  onRefreshReadiness,
  onOpenConsole,
  onTriggerAction,
}: LoraColabPanelProps) {
  const { t } = useI18n();
  const [selectedGpu, setSelectedGpu] = useState<GpuPreset>(gpu);
  const [session, setSession] = useState(`comfy-${gpu.toLowerCase()}`);
  const [customSession, setCustomSession] = useState(false);
  const [resume, setResume] = useState(false);
  const [selectedCheckpoint, setSelectedCheckpoint] = useState<string>(LATEST_CHECKPOINT_VALUE);
  const [confirmMode, setConfirmMode] = useState<"auto" | "train" | null>(null);

  useEffect(() => {
    setSelectedGpu(gpu);
  }, [gpu]);

  const rawRemoteCheckpoints = readiness?.remote?.remoteCheckpoints;
  const remoteCheckpoints = rawRemoteCheckpoints ?? [];
  useEffect(() => {
    if (
      selectedCheckpoint !== LATEST_CHECKPOINT_VALUE &&
      !(rawRemoteCheckpoints?.includes(selectedCheckpoint) ?? false)
    ) {
      setSelectedCheckpoint(LATEST_CHECKPOINT_VALUE);
    }
  }, [rawRemoteCheckpoints, selectedCheckpoint]);

  const matchedInstanceName = colabInstances.find((c) => matchesInstanceGpu(c, selectedGpu))?.name;
  const matchedReadinessName =
    readiness?.session && readiness.session.toLowerCase().includes(selectedGpu.toLowerCase())
      ? readiness.session
      : undefined;

  useEffect(() => {
    const first = matchedReadinessName ?? matchedInstanceName;
    if (first && !customSession && !colabInstances.some((i) => i.name === session)) {
      setSession(first);
    }
  }, [colabInstances, customSession, matchedInstanceName, matchedReadinessName, session]);

  const handleGpuChange = (nextGpu: GpuPreset) => {
    setSelectedGpu(nextGpu);
    if (!customSession) {
      const match = colabInstances.find((c) => matchesInstanceGpu(c, nextGpu));
      setSession(match ? match.name : `comfy-${nextGpu.toLowerCase()}`);
    }
  };

  const trimmedSession = session.trim();
  const jobRunning = isJobActiveStatus(activeJob?.status);
  const remoteTrainRunning = Boolean(readiness?.remote?.trainRunning);
  const parsedSteps = Number.isFinite(targetSteps) && targetSteps > 0 ? targetSteps : null;
  const sessionLabel = trimmedSession || readiness?.session || `comfy-${selectedGpu.toLowerCase()}`;
  const resumeMode = resume ? t("loraColab.resumeOn") : t("loraColab.resumeOff");
  const latestLabel =
    remoteCheckpoints.length > 0
      ? t("loraColab.deployAutoLatestNamed", { name: remoteCheckpoints[0] ?? "" })
      : t("loraColab.deployAutoLatest");

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <Rocket className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <CardTitle>{t("loraColab.title")}</CardTitle>
          <InfoTip text={t("loraColab.tip")} />
        </div>
        {planSummary ? (
          <div className="lora-colab-metrics">
            <MetricTile size="xs" label={t("loraColab.planImagesLabel")} value={planSummary.imageCount} />
            <MetricTile size="xs" label={t("loraColab.planBatchLabel")} value={planSummary.batchSize} />
            <MetricTile size="xs" label={t("loraColab.planEpochsLabel")} value={planSummary.maxTrainEpochs} />
            {planSummary.networkDim != null && planSummary.networkAlpha != null ? (
              <MetricTile
                size="xs"
                label={t("loraColab.planDimLabel")}
                value={`${planSummary.networkDim} / ${planSummary.networkAlpha}`}
              />
            ) : null}
            {planSummary.preset === "locon" && planSummary.convDim != null && planSummary.convAlpha != null ? (
              <MetricTile
                size="xs"
                label={t("loraColab.planConvLabel")}
                value={`${planSummary.convDim} / ${planSummary.convAlpha}`}
              />
            ) : null}
            {planSummary.maskedLoss ? (
              <MetricTile
                size="xs"
                label={t("loraColab.planMaskLabel")}
                value={t("loraColab.planMaskActive")}
                tone="amber"
              />
            ) : null}
            <MetricTile
              size="xs"
              label={t("loraColab.planStepsLabel")}
              value={planSummary.totalSteps}
              tone="blue"
            />
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="pt-3 space-y-3">
        <LoraReadinessBar
          readiness={readiness}
          loading={readinessLoading}
          jobRunning={jobRunning}
          onRefresh={onRefreshReadiness}
          onAttachTrain={onAttachTrain}
        />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <ActionTip text={remoteTrainRunning ? t("loraColab.autoTrainRunningTip") : t("loraColab.autoTrainTip")}>
              <Button size="sm" variant="primary" disabled={jobRunning} onClick={() => setConfirmMode("auto")}>
                {jobRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                {t("loraColab.autoTrain")}
              </Button>
            </ActionTip>

            <ActionTip text={t("loraColab.resumeTip")}>
              <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5">
                <span className="text-[11px] text-[var(--fg-secondary)]">{t("loraColab.resumeSwitch")}</span>
                <Switch checked={resume} onCheckedChange={setResume} />
              </div>
            </ActionTip>
          </div>

          <div className="flex items-center gap-1.5">
            <Select value={selectedGpu} disabled={jobRunning} onValueChange={(v) => handleGpuChange(v as GpuPreset)}>
              <SelectTrigger className="w-24 tabular-mono">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GPU_OPTIONS.map((opt) => (
                  <SelectItem key={opt} value={opt}>
                    {opt}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {colabInstances.length > 0 ? (
              <Select
                value={!customSession && colabInstances.some((c) => c.name === session) ? session : "__custom__"}
                onValueChange={(val) => {
                  if (val === "__custom__") {
                    setCustomSession(true);
                  } else {
                    setCustomSession(false);
                    setSession(val);
                  }
                }}
              >
                <SelectTrigger className="w-36">
                  <SelectValue placeholder={t("loraColab.selectSession")} />
                </SelectTrigger>
                <SelectContent>
                  {colabInstances.map((inst) => (
                    <SelectItem key={inst.name} value={inst.name}>
                      {inst.name}
                    </SelectItem>
                  ))}
                  <SelectItem value="__custom__">{t("loraColab.customSession")}</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
            {colabInstances.length === 0 || customSession ? (
              <Input
                value={session}
                onChange={(e) => setSession(e.target.value)}
                placeholder={`comfy-${selectedGpu.toLowerCase()}`}
                className="w-32"
              />
            ) : null}
          </div>
        </div>

        <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3">
          <Disclosure defaultOpen={false} title={t("loraColab.advancedToggle")} contentClassName="pt-2 pb-3">
            <div className="flex flex-wrap gap-2">
              <ActionTip text={t("loraColab.pushDatasetTip")}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!trimmedSession || jobRunning}
                  onClick={() => onTriggerAction("push", { session: trimmedSession, preset })}
                >
                  <CloudUpload className="h-3.5 w-3.5" />
                  {t("loraColab.pushDataset")}
                </Button>
              </ActionTip>
              <ActionTip text={t("loraColab.setupEnvTip")}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!trimmedSession || jobRunning}
                  onClick={() => onTriggerAction("setup", { session: trimmedSession })}
                >
                  <Wrench className="h-3.5 w-3.5" />
                  {t("loraColab.setupEnv")}
                </Button>
              </ActionTip>
              <ActionTip text={t("loraColab.trainOnlyTip")}>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!trimmedSession || jobRunning}
                  onClick={() => setConfirmMode("train")}
                >
                  <Play className="h-3.5 w-3.5" />
                  {t("loraColab.trainOnly")}
                </Button>
              </ActionTip>
            </div>
          </Disclosure>
        </div>

        <div className="lora-colab-deploy-box">
          <div className="lora-colab-deploy-box__header">
            <div className="flex items-center gap-2">
              <PackageCheck className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
              <span className="lora-colab-deploy-box__title">{t("loraColab.deploySectionTitle")}</span>
            </div>
            <Button size="sm" variant="ghost" disabled={readinessLoading} onClick={onRefreshReadiness}>
              <RefreshCw className={`h-3 w-3 ${readinessLoading ? "animate-spin" : ""}`} />
              {t("common.refresh")}
            </Button>
          </div>
          <span className="lora-colab-deploy-box__hint">
            {remoteCheckpoints.length > 0
              ? t("loraColab.deployCountHint", { count: remoteCheckpoints.length })
              : t("loraColab.deployEmptyHint")}
          </span>
          <div className="lora-colab-deploy-box__controls">
            <div className="lora-colab-deploy-box__select">
              <Select
                value={selectedCheckpoint}
                disabled={jobRunning}
                onValueChange={setSelectedCheckpoint}
              >
                <SelectTrigger aria-label={t("loraColab.deployCheckpointLabel")} className="tabular-mono">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={LATEST_CHECKPOINT_VALUE}>{latestLabel}</SelectItem>
                  {remoteCheckpoints.map((ckpt) => (
                    <SelectItem key={ckpt} value={ckpt} className="tabular-mono">
                      {ckpt}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <ActionTip text={t("loraColab.deployTip")}>
              <Button
                size="sm"
                variant="secondary"
                disabled={!trimmedSession || jobRunning}
                onClick={() =>
                  onTriggerAction("deploy", {
                    session: trimmedSession,
                    checkpointName:
                      selectedCheckpoint === LATEST_CHECKPOINT_VALUE ? undefined : selectedCheckpoint,
                  })
                }
              >
                <PackageCheck className="h-3.5 w-3.5" />
                {t("loraColab.deploy")}
              </Button>
            </ActionTip>
          </div>
        </div>

        {activeJob && isLoraJobKind(activeJob.kind) ? (
          <ActiveJobBanner job={activeJob} onOpenConsole={onOpenConsole} />
        ) : null}
      </CardContent>

      <ConfirmDialog
        open={confirmMode !== null}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmMode(null);
          }
        }}
        variant={remoteTrainRunning ? "destructive" : "primary"}
        title={
          remoteTrainRunning
            ? t("loraColab.confirmRunningTitle")
            : confirmMode === "auto"
              ? t("loraColab.confirmAutoTitle")
              : t("loraColab.confirmTrainTitle")
        }
        description={
          remoteTrainRunning
            ? t("loraColab.confirmRunningDesc", { session: sessionLabel })
            : confirmMode === "auto"
              ? t("loraColab.confirmAutoDesc", {
                  session: trimmedSession || selectedGpu,
                  preset: preset.toUpperCase(),
                  resumeMode,
                })
              : t("loraColab.confirmTrainDesc", {
                  session: trimmedSession,
                  preset: preset.toUpperCase(),
                  resumeMode,
                })
        }
        confirmLabel={
          remoteTrainRunning
            ? confirmMode === "auto"
              ? t("loraColab.confirmRunningAutoBtn")
              : t("loraColab.confirmRunningTrainBtn")
            : confirmMode === "auto"
              ? t("loraColab.confirmAutoBtn")
              : t("loraColab.confirmTrainBtn")
        }
        onConfirm={() => {
          if (confirmMode === "auto") {
            onAutoTrain({
              gpu: selectedGpu,
              session: trimmedSession || undefined,
              preset,
              targetSteps: parsedSteps,
              resume,
            });
          } else if (confirmMode === "train") {
            onTriggerAction("train", {
              session: trimmedSession,
              preset,
              targetSteps: parsedSteps,
              resume,
            });
          }
        }}
      />
    </Card>
  );
}
