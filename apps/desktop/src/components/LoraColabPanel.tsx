import { useEffect, useState } from "react";
import { ChevronDown, CloudUpload, Loader2, PackageCheck, Play, Rocket, Terminal, Wrench } from "lucide-react";
import type { ComfyInstance, GpuPreset, JobSnapshot, LoraColabReadiness, LoraPlan } from "@/api/types";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { LoraReadinessBar } from "@/components/LoraReadinessBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ActionTip, InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";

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

const GPU_OPTIONS: GpuPreset[] = ["L4", "A100", "T4"];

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
  const [checkpointName, setCheckpointName] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"auto" | "train" | null>(null);

  useEffect(() => {
    setSelectedGpu(gpu);
  }, [gpu]);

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
  const jobRunning = activeJob?.status === "running";
  const remoteTrainRunning = Boolean(readiness?.remote?.trainRunning);
  const parsedSteps = Number.isFinite(targetSteps) && targetSteps > 0 ? targetSteps : null;
  const sessionLabel = trimmedSession || readiness?.session || `comfy-${selectedGpu.toLowerCase()}`;
  const resumeMode = resume ? t("loraColab.resumeOn") : t("loraColab.resumeOff");

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <Rocket className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <CardTitle>{t("loraColab.title")}</CardTitle>
          <InfoTip text={t("loraColab.tip")} />
        </div>
        {planSummary ? (
          <div className="flex flex-wrap items-center gap-1.5 tabular-mono">
            <Badge variant="outline">{t("loraColab.planImages", { count: planSummary.imageCount })}</Badge>
            <Badge variant="outline">Batch {planSummary.batchSize}</Badge>
            <Badge variant="outline">Epochs {planSummary.maxTrainEpochs}</Badge>
            {planSummary.networkDim != null && planSummary.networkAlpha != null ? (
              <Badge variant="outline">
                Dim {planSummary.networkDim}/{planSummary.networkAlpha}
              </Badge>
            ) : null}
            {planSummary.preset === "locon" && planSummary.convDim != null && planSummary.convAlpha != null ? (
              <Badge variant="outline">
                Conv {planSummary.convDim}/{planSummary.convAlpha}
              </Badge>
            ) : null}
            {planSummary.maskedLoss ? <Badge variant="amber">{t("loraColab.planMask")}</Badge> : null}
            <Badge variant="blue">{t("loraColab.planSteps", { steps: planSummary.totalSteps })}</Badge>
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

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-1.5 text-[11px] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] cursor-pointer"
            >
              <span>{t("loraColab.advancedToggle")}</span>
              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""}`} />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-2 space-y-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3">
              <div className="space-y-1">
                <label className="text-[11px] text-[var(--fg-secondary)]">{t("loraColab.checkpointLabel")}</label>
                <Input
                  value={checkpointName}
                  onChange={(e) => setCheckpointName(e.target.value)}
                  placeholder={t("loraColab.checkpointPlaceholder")}
                  className="max-w-sm tabular-mono"
                />
              </div>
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
                <ActionTip text={t("loraColab.deployTip")}>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!trimmedSession || jobRunning}
                    onClick={() =>
                      onTriggerAction("deploy", {
                        session: trimmedSession,
                        checkpointName: checkpointName.trim() || undefined,
                      })
                    }
                  >
                    <PackageCheck className="h-3.5 w-3.5" />
                    {t("loraColab.deploy")}
                  </Button>
                </ActionTip>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>

        {activeJob && activeJob.kind.startsWith("lora-") ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              {activeJob.status === "running" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--geist-blue)] shrink-0" />
              ) : (
                <Terminal className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
              )}
              <span className="truncate font-medium text-[var(--fg-primary)]">{activeJob.label}</span>
              <JobStatusBadge status={activeJob.status} />
            </div>
            <Button size="sm" variant="secondary" onClick={onOpenConsole}>
              <Terminal className="h-3 w-3" />
              {t("job.openConsole")}
            </Button>
          </div>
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
