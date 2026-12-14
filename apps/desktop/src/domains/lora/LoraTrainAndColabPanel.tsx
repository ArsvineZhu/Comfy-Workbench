import { useState } from "react";
import type {
  ColabReadinessView,
  JobOutputLine,
  JobView,
  LoraColabSyncOutput,
  LoraPreparedDatasetView,
  RemoteExecOutput,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { Check, CloudUpload, Download, Layers, RefreshCw, Rocket, ShieldAlert, Sparkles, Square, X } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Input, JobProgressBar, JobStatusBadge, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from "../../ui";
import { VRAM_TIER_PRESETS, resolveVPredFlags, tx } from "./loraTypes";

interface LoraTrainAndColabPanelProps {
  readonly projectName: string;
  readonly predictionType: string;
  readonly prepared: LoraPreparedDatasetView | null;
  readonly plan: TrainingPlanView | null;
  readonly readiness: ColabReadinessView | undefined;
  readonly syncOutput: LoraColabSyncOutput | null;
  readonly fetchOutput: RemoteExecOutput | null;
  readonly activeJob: JobView | null;
  readonly jobLines: readonly JobOutputLine[];
  readonly busy: boolean;
  readonly onPrepareDataset: (vramMib: number, outputDir?: string) => Promise<void>;
  readonly onGeneratePlan: (vramMib: number) => Promise<void>;
  readonly onRefreshReadiness: () => void;
  readonly onStartColabTrain: (payload: {
    sessionName?: string;
    vramMib: number;
    resume: boolean;
  }) => Promise<void>;
  readonly onSyncColab: (sessionName?: string) => Promise<void>;
  readonly onFetchCheckpoints: (sessionName?: string, modelNames?: readonly string[]) => Promise<void>;
  readonly onApproveJob: (jobId: string) => Promise<void>;
  readonly onRejectJob: (jobId: string) => Promise<void>;
  readonly onSubmitJobInput: (jobId: string, promptId: string | undefined, value: string) => Promise<void>;
  readonly onCancelJob: (jobId: string) => Promise<void>;
}

export function LoraTrainAndColabPanel({
  projectName,
  predictionType,
  prepared,
  plan,
  readiness,
  syncOutput,
  fetchOutput,
  activeJob,
  jobLines,
  busy,
  onPrepareDataset,
  onGeneratePlan,
  onRefreshReadiness,
  onStartColabTrain,
  onSyncColab,
  onFetchCheckpoints,
  onApproveJob,
  onRejectJob,
  onSubmitJobInput,
  onCancelJob,
}: LoraTrainAndColabPanelProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [vramTierMib, setVramTierMib] = useState("23040");
  const [outputDir, setOutputDir] = useState("");
  const [sessionName, setSessionName] = useState(readiness?.sessionName ?? "comfy-l4");
  const [resumeTrain, setResumeTrain] = useState(false);
  const [selectedCheckpoint, setSelectedCheckpoint] = useState("__all__");
  const [promptReply, setPromptReply] = useState("");

  const numericVram = Number.parseInt(vramTierMib, 10) || 23040;
  const vpredFlags = resolveVPredFlags(predictionType, plan);
  const checkpoints =
    syncOutput?.remoteCheckpoints ?? readiness?.remoteCheckpoints ?? [];

  return (
    <div className="space-y-4">
      {activeJob ? (
        <Card className="p-3.5 space-y-2.5" data-testid="lora-train-job-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <strong>{activeJob.label || activeJob.kind}</strong>
              <JobStatusBadge status={activeJob.status} />
              <code className="font-mono text-[11px] text-[var(--fg-muted)]">{activeJob.id}</code>
            </div>
            {activeJob.status === "queued" || activeJob.status === "running" || activeJob.status === "waitingInput" ? (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void onCancelJob(activeJob.id)}>
                <Square className="h-3 w-3" />
                <span>{t("common.cancel")}</span>
              </Button>
            ) : null}
          </div>
          {activeJob.status === "awaitingApproval" ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--geist-amber)] bg-[var(--geist-amber-soft)] p-2.5 text-xs" role="alert">
              <span className="inline-flex items-center gap-1.5 font-medium">
                <ShieldAlert className="h-4 w-4 text-[var(--geist-amber)]" />
                <span>
                  {tx(locale, "云端训练作业受 RiskProtected 保护，请批准执行", "RiskProtected Cloud Training Awaiting Approval")}
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void onRejectJob(activeJob.id)}>
                  <X className="h-3.5 w-3.5" />
                  <span>{t("agent.reject")}</span>
                </Button>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void onApproveJob(activeJob.id)}>
                  <Check className="h-3.5 w-3.5" />
                  <span>{t("agent.approve")}</span>
                </Button>
              </div>
            </div>
          ) : null}
          {activeJob.status === "waitingInput" && activeJob.pendingPrompt ? (
            <div className="flex items-center gap-2 rounded border border-[var(--geist-blue)] p-2 text-xs">
              <span className="font-medium">{activeJob.pendingPrompt.title}:</span>
              <Input
                value={promptReply}
                onChange={(e) => setPromptReply(e.currentTarget.value)}
                aria-label={activeJob.pendingPrompt.title}
              />
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !promptReply.trim()}
                onClick={() => {
                  void onSubmitJobInput(activeJob.id, activeJob.pendingPrompt?.promptId, promptReply.trim());
                  setPromptReply("");
                }}
              >
                {t("common.confirm")}
              </Button>
            </div>
          ) : null}
          <JobProgressBar job={activeJob} />
          {jobLines.length > 0 ? (
            <pre className="lora-log-box">{jobLines.map((l) => `${l.line}\n`).join("")}</pre>
          ) : null}
        </Card>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-[var(--fg-secondary)]" />
              <h3 className="font-semibold">
                {tx(locale, "训练集构建与 RGBA 水印遮罩写出 (lora.prepare)", "Dataset Preparation & RGBA Watermark Masks")}
              </h3>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void onPrepareDataset(numericVram, outputDir.trim() || undefined)}
            >
              <span>{t("lora.samples.prepare")}</span>
            </Button>
          </div>
          <Input
            value={outputDir}
            onChange={(e) => setOutputDir(e.currentTarget.value)}
            placeholder={tx(locale, "可选输出目录覆盖 (默认受控数据目录)…", "Optional outputDir override…")}
            aria-label="Prepare dataset outputDir"
            className="font-mono"
          />
          {prepared ? (
            <div className="space-y-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="green">active: {prepared.activeImages}</Badge>
                <Badge variant={prepared.maskedImages > 0 ? "blue" : "outline"}>
                  RGBA masked: {prepared.maskedImages}
                </Badge>
                <Badge variant={prepared.alphaMaskEnabled ? "blue" : "outline"}>
                  alphaMask: {prepared.alphaMaskEnabled ? "ON" : "OFF"}
                </Badge>
                <Badge variant={prepared.maskedLossEnabled ? "amber" : "outline"}>
                  maskedLoss: {prepared.maskedLossEnabled ? "ON" : "OFF"}
                </Badge>
              </div>
              <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                {prepared.trainConfigPath}
              </div>
            </div>
          ) : null}
        </Card>
        <Card className="p-4 space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">
              {tx(locale, "显存分档训练规划预览 (lora.plan)", "VRAM-Tier Training Plan Preview")}
            </h3>
            <div className="flex items-center gap-1.5">
              <Select value={vramTierMib} onValueChange={setVramTierMib}>
                <SelectTrigger aria-label="Target VRAM tier">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VRAM_TIER_PRESETS.map((tier) => (
                    <SelectItem key={tier.mib} value={String(tier.mib)}>
                      {tier.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void onGeneratePlan(numericVram)}
              >
                {t("lora.config.generatePlan")}
              </Button>
            </div>
          </div>
          {plan ? (
            <div className="space-y-2 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="blue">{plan.vramTier}</Badge>
                <Badge variant="outline">
                  Batch {plan.batchSize} × Accum {plan.gradAccum}
                </Badge>
                <Badge variant="outline">
                  {plan.epochs} epochs · {plan.totalSteps} steps
                </Badge>
                <Badge variant="outline">
                  Dim {plan.networkDim}/{plan.networkAlpha}
                  {plan.convDim ? ` · Conv ${plan.convDim}/${plan.convAlpha ?? 0}` : ""}
                </Badge>
                <Badge variant="outline">{plan.optimizer}</Badge>
                {plan.maskedLoss ? <Badge variant="amber">maskedLoss</Badge> : null}
              </div>
              {vpredFlags.active ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  <Sparkles className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                  <span className="font-semibold">NoobAI-XL V-Pred 1.0:</span>
                  <Badge variant={plan.vParameterization ? "blue" : "outline"}>
                    vParameterization={String(plan.vParameterization)}
                  </Badge>
                  <Badge variant={plan.zeroTerminalSnr ? "green" : "outline"}>
                    zeroTerminalSnr={String(plan.zeroTerminalSnr)}
                  </Badge>
                  <Badge variant={plan.scaleVPredLossLikeNoisePred ? "amber" : "outline"}>
                    scaleVPredLossLikeNoisePred={String(plan.scaleVPredLossLikeNoisePred)}
                  </Badge>
                </div>
              ) : null}
            </div>
          ) : null}
        </Card>
      </div>
      <Card className="p-4 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Rocket className="h-4 w-4 text-[var(--geist-blue)]" />
            <h3 className="font-semibold">{t("loraColab.title")}</h3>
            <Badge variant="blue">RiskProtected · {projectName}</Badge>
            {readiness?.trainRunning ? (
              <Badge variant="green">
                PID {readiness.trainPid ?? "active"} running
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="outline" disabled={busy} onClick={onRefreshReadiness}>
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{tx(locale, "探针就绪检查", "Probe Readiness")}</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void onSyncColab(sessionName.trim() || undefined)}
            >
              <CloudUpload className="h-3.5 w-3.5" />
              <span>{tx(locale, "同步远端状态与日志", "Sync Remote")}</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void onStartColabTrain({
                  sessionName: sessionName.trim() || undefined,
                  vramMib: numericVram,
                  resume: resumeTrain,
                })
              }
            >
              <Rocket className="h-3.5 w-3.5" />
              <span>{t("loraColab.autoTrain")}</span>
            </Button>
          </div>
        </div>
        {readiness ? (
          <div className="lora-readiness-grid">
            <Badge variant={readiness.authenticated ? "green" : "amber"}>
              OAuth: {readiness.authenticated ? "OK" : "Pending"}
            </Badge>
            <Badge variant={readiness.sessionAvailable ? "green" : "outline"}>
              Session: {readiness.sessionName ?? (readiness.sessionAvailable ? "Ready" : "Offline")}
            </Badge>
            <Badge variant={readiness.driveMounted ? "green" : "outline"}>
              Drive: {readiness.driveMounted ? "Mounted" : "Unmounted"}
            </Badge>
            <Badge variant={readiness.sdScriptsReady ? "green" : "outline"}>
              sd-scripts: {readiness.sdScriptsReady ? "Ready" : "Init needed"}
            </Badge>
            <Badge variant={readiness.baseModelReady ? "green" : "outline"}>
              Base Model: {readiness.baseModelReady ? "Staged" : "Missing"}
            </Badge>
            {readiness.gpuName ? (
              <Badge variant="blue">
                {readiness.gpuName} ({Math.round(readiness.vramFreeMib / 1024)}/{Math.round(readiness.vramTotalMib / 1024)} GiB)
              </Badge>
            ) : null}
          </div>
        ) : null}
        <div className="grid gap-3 pt-1 sm:grid-cols-3 items-center">
          <div className="space-y-1">
            <span className="text-[var(--fg-secondary)]">{t("loraColab.selectSession")}</span>
            <Input
              value={sessionName}
              onChange={(e) => setSessionName(e.currentTarget.value)}
              aria-label="Colab training session name"
              className="font-mono"
            />
          </div>
          <div className="flex items-center justify-between rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5">
            <span>{t("loraColab.resumeSwitch")}</span>
            <Switch
              checked={resumeTrain}
              aria-label={t("loraColab.resumeSwitch")}
              onCheckedChange={setResumeTrain}
            />
          </div>
          <div className="flex items-center gap-1.5">
            <Select value={selectedCheckpoint} onValueChange={setSelectedCheckpoint}>
              <SelectTrigger aria-label={t("loraColab.deployCheckpointLabel")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">{t("loraColab.deployAutoLatest")}</SelectItem>
                {checkpoints.map((ckpt) => (
                  <SelectItem key={ckpt} value={ckpt}>
                    {ckpt}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void onFetchCheckpoints(
                  sessionName.trim() || undefined,
                  selectedCheckpoint === "__all__" ? undefined : [selectedCheckpoint],
                )
              }
            >
              <Download className="h-3.5 w-3.5" />
              <span>{tx(locale, "取回权重", "Fetch")}</span>
            </Button>
          </div>
        </div>
        {syncOutput?.tailLog ? (
          <pre className="lora-log-box">{syncOutput.tailLog}</pre>
        ) : null}
        {fetchOutput ? (
          <pre className="max-h-24 overflow-auto rounded bg-[var(--bg-app)] p-2 font-mono text-[10px]">
            [exit {fetchOutput.exitCode}] {fetchOutput.output}
          </pre>
        ) : null}
      </Card>
    </div>
  );
}
