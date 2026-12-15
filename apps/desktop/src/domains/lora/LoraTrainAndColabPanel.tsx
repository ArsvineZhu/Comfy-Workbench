import { useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Cloud,
  Download,
  FolderCog,
  Loader2,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Sliders,
  Square,
  TerminalSquare,
  X,
} from "lucide-react";
import type {
  ColabReadinessView,
  JobView,
  LoraPreparedDatasetView,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  ActionTip,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  JobProgressBar,
  JobStatusBadge,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from "../../ui";
import { VRAM_TIER_PRESETS } from "./loraTypes";

export interface LoraTrainAndColabPanelProps {
  readonly projectName: string;
  readonly activeItemCount: number;
  readonly rawItemCount: number;
  readonly readiness: ColabReadinessView | null;
  readonly prepareResult: LoraPreparedDatasetView | null;
  readonly planResult: TrainingPlanView | null;
  readonly activeTrainJob: JobView | null;
  readonly logLines: readonly string[];
  readonly busy: boolean;
  readonly onRefreshReadiness: () => Promise<void>;
  readonly onOpenTerminal: () => void;
  readonly onPrepare: (vramMib: number, outputDir?: string) => Promise<void>;
  readonly onPlan: (vramMib: number) => Promise<void>;
  readonly onLaunchTrain: (
    sessionName: string | undefined,
    vramMib: number,
    resume: boolean,
  ) => Promise<void>;
  readonly onSyncColab: (sessionName?: string) => Promise<void>;
  readonly onFetchColabModels: (sessionName?: string) => Promise<void>;
  readonly onApproveJob: (jobId: string) => Promise<void>;
  readonly onRejectJob: (jobId: string) => Promise<void>;
  readonly onReplyJobInput: (jobId: string, value: string) => Promise<void>;
  readonly onCancelJob: (jobId: string) => Promise<void>;
}

export function LoraTrainAndColabPanel({
  activeItemCount,
  rawItemCount,
  readiness,
  prepareResult,
  planResult,
  activeTrainJob,
  logLines,
  busy,
  onRefreshReadiness,
  onOpenTerminal,
  onPrepare,
  onPlan,
  onLaunchTrain,
  onSyncColab,
  onFetchColabModels,
  onApproveJob,
  onRejectJob,
  onReplyJobInput,
  onCancelJob,
}: LoraTrainAndColabPanelProps) {
  const { t } = useI18n();
  const [vramMib, setVramMib] = useState<number>(readiness?.vramTotalMib || 23040);
  const [outputDir, setOutputDir] = useState("");
  const [sessionName, setSessionName] = useState(readiness?.sessionName ?? "");
  const [selectedCheckpoint, setSelectedCheckpoint] = useState("__latest__");
  const [resume, setResume] = useState(false);
  const [promptInput, setPromptInput] = useState("");

  const effectiveVram =
    readiness?.vramTotalMib && readiness.vramTotalMib > 0 ? readiness.vramTotalMib : vramMib;
  const effectiveSession = sessionName.trim() || readiness?.sessionName || undefined;

  const datasetValue =
    activeItemCount > 0
      ? t("loraReadiness.preparedCount", { count: activeItemCount })
      : rawItemCount > 0
        ? t("loraReadiness.rawCount", { count: rawItemCount })
        : t("loraReadiness.needImages");

  const readinessChecks = readiness
    ? [
        {
          id: "auth",
          label: t("loraReadiness.authLabel"),
          val: readiness.authenticated ? t("loraReadiness.authOk") : t("loraReadiness.authMissing"),
          ok: readiness.authenticated,
        },
        {
          id: "dataset",
          label: t("loraReadiness.datasetLabel"),
          val: datasetValue,
          ok: activeItemCount > 0,
        },
        {
          id: "runtime",
          label: t("loraReadiness.runtimeLabel"),
          val: readiness.sessionAvailable
            ? readiness.sessionName || t("loraReadiness.envReady")
            : t("loraReadiness.autoGpu"),
          ok: readiness.sessionAvailable,
        },
        {
          id: "drive",
          label: t("loraReadiness.driveLabel"),
          val: readiness.driveMounted
            ? t("loraReadiness.driveMounted")
            : t("loraReadiness.drivePending"),
          ok: readiness.driveMounted,
        },
        {
          id: "env",
          label: t("loraReadiness.envLabel"),
          val:
            readiness.venvReady && readiness.sdScriptsReady
              ? t("loraReadiness.envReady")
              : t("loraReadiness.envPending"),
          ok: readiness.venvReady && readiness.sdScriptsReady,
        },
        {
          id: "model",
          label: t("loraReadiness.modelLabel"),
          val: readiness.baseModelReady
            ? t("loraReadiness.modelCached")
            : t("loraReadiness.modelAuto"),
          ok: readiness.baseModelReady,
        },
      ]
    : [];

  return (
    <div className="space-y-3">
      <div className="lora-readiness">
        {readiness?.trainRunning && readiness.sessionName ? (
          <div className="lora-readiness__live">
            <div className="flex items-center gap-2 text-xs font-semibold">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--geist-blue)]" />
              <span>{t("loraReadiness.liveBannerTitle", { session: readiness.sessionName })}</span>
              {readiness.trainPid ? <Badge variant="blue">PID {readiness.trainPid}</Badge> : null}
            </div>
            <div className="flex items-center gap-1.5">
              <ActionTip text={t("loraReadiness.attachTrainTip")}>
                <Button size="sm" variant="primary" onClick={onOpenTerminal}>
                  <TerminalSquare className="h-3.5 w-3.5" />
                  <span>{t("loraReadiness.attachTrain")}</span>
                </Button>
              </ActionTip>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => void onRefreshReadiness()}
              >
                <RefreshCw className="h-3 w-3" />
                <span>{t("common.refresh")}</span>
              </Button>
            </div>
          </div>
        ) : null}

        <div className="lora-readiness__bar">
          {!readiness ? (
            <span className="text-xs text-[var(--fg-muted)]">{t("loraReadiness.checking")}</span>
          ) : (
            <div className="lora-readiness__checks">
              {readinessChecks.map((chk) => (
                <span key={chk.id} className="lora-readiness__item" data-ready={chk.ok}>
                  {chk.ok ? (
                    <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--geist-green)]" />
                  ) : (
                    <AlertCircle className="h-3 w-3 shrink-0 text-[var(--geist-amber)]" />
                  )}
                  <span className="text-[var(--fg-muted)]">{chk.label}:</span>
                  <span className="lora-readiness__item-val">{chk.val}</span>
                </span>
              ))}
              {readiness.gpuName ? (
                <span className="lora-readiness__item" data-ready="true">
                  <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--geist-green)]" />
                  <span className="font-mono">
                    {t("loraReadiness.vramFree", {
                      gpu: readiness.gpuName,
                      gb: (readiness.vramFreeMib / 1024).toFixed(1),
                    })}
                  </span>
                </span>
              ) : null}
            </div>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void onRefreshReadiness()}
          >
            <RefreshCw className="h-3 w-3" />
            <span>{t("common.refresh")}</span>
          </Button>
        </div>
      </div>

      {activeTrainJob ? (
        <Card data-testid="lora-train-job-card">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold">
                <JobStatusBadge status={activeTrainJob.status} />
                <span>{activeTrainJob.label}</span>
              </div>
              {(activeTrainJob.status === "running" ||
                activeTrainJob.status === "queued" ||
                activeTrainJob.status === "waitingInput") && (
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="secondary" onClick={onOpenTerminal}>
                    <TerminalSquare className="h-3.5 w-3.5" />
                    <span>{t("job.openConsole")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void onCancelJob(activeTrainJob.id)}
                  >
                    <Square className="h-3 w-3" />
                    <span>{t("common.cancel")}</span>
                  </Button>
                </div>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5 text-xs">
            <JobProgressBar job={activeTrainJob} />
            {activeTrainJob.status === "awaitingApproval" ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--geist-amber)] p-2.5">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="h-4 w-4 text-[var(--geist-amber)]" />
                  <span className="font-medium">{t("prompt.approval.title")}</span>
                  <Badge variant="amber">{t("prompt.approval.riskBadge")}</Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void onRejectJob(activeTrainJob.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                    <span>{t("agent.reject")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void onApproveJob(activeTrainJob.id)}
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>{t("agent.approve")}</span>
                  </Button>
                </div>
              </div>
            ) : null}
            {activeTrainJob.status === "waitingInput" && activeTrainJob.pendingPrompt ? (
              <div className="flex items-center gap-2">
                <Input
                  type={activeTrainJob.pendingPrompt.secret ? "password" : "text"}
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.currentTarget.value)}
                  placeholder={t("prompt.waitingInput.placeholder")}
                  aria-label={t("prompt.waitingInput.title")}
                />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!promptInput.trim()}
                  onClick={() => {
                    const val = promptInput.trim();
                    setPromptInput("");
                    void onReplyJobInput(activeTrainJob.id, val);
                  }}
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{t("common.confirm")}</span>
                </Button>
              </div>
            ) : null}
            {logLines.length > 0 ? (
              <div className="max-h-36 overflow-y-auto rounded bg-[var(--bg-stage)] p-2 font-mono text-[11px] text-zinc-200">
                {logLines.slice(-40).map((ln, idx) => (
                  <div key={`${idx}-${ln.slice(0, 14)}`}>{ln}</div>
                ))}
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-xs">
                <FolderCog className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("lora.samples.prepare")}</span>
              </CardTitle>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void onPrepare(effectiveVram, outputDir.trim() || undefined)}
              >
                <span>{t("lora.trainPrepareBtn")}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5 text-xs">
            <div className="flex items-center gap-2">
              <Select value={String(vramMib)} onValueChange={(val) => setVramMib(Number(val))}>
                <SelectTrigger aria-label={t("lora.trainVramTier")} className="w-40">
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
              <Input
                value={outputDir}
                onChange={(e) => setOutputDir(e.currentTarget.value)}
                placeholder={t("lora.trainOutPlaceholder")}
                aria-label={t("lora.trainOutPlaceholder")}
                className="flex-1 font-mono"
              />
            </div>
            {prepareResult ? (
              <div className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 font-mono text-[11px]">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="green">
                    {t("loraColab.planImagesLabel")}: {prepareResult.activeImages}
                  </Badge>
                  <Badge variant="amber">
                    {t("loraColab.planMaskLabel")}: {prepareResult.maskedImages}
                  </Badge>
                </div>
                <div className="truncate text-[var(--fg-secondary)]">
                  {prepareResult.trainConfigPath}
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-xs">
                <Sliders className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("lora.config.generatePlan")}</span>
              </CardTitle>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void onPlan(effectiveVram)}
              >
                <span>{t("lora.trainPlanBtn")}</span>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-2 text-xs">
            {planResult ? (
              <div className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 font-mono text-[11px] sm:grid-cols-3">
                <div>
                  <span className="text-[var(--fg-muted)]">{t("lora.trainVramTier")}:</span>{" "}
                  {planResult.vramTier}
                </div>
                <div>
                  <span className="text-[var(--fg-muted)]">{t("loraColab.planEpochsLabel")}:</span>{" "}
                  {planResult.epochs}
                </div>
                <div>
                  <span className="text-[var(--fg-muted)]">{t("loraColab.planStepsLabel")}:</span>{" "}
                  {planResult.totalSteps}
                </div>
                <div>
                  <span className="text-[var(--fg-muted)]">{t("loraColab.planBatchLabel")}:</span>{" "}
                  {planResult.batchSize}×{planResult.gradAccum}
                </div>
                <div>
                  <span className="text-[var(--fg-muted)]">{t("loraColab.planDimLabel")}:</span>{" "}
                  {planResult.networkDim}/{planResult.networkAlpha}
                </div>
                <div>
                  <span className="text-[var(--fg-muted)]">{t("loraColab.planLrLabel")}:</span>{" "}
                  {planResult.unetLr}
                </div>
              </div>
            ) : (
              <p className="text-[var(--fg-muted)]">{t("loraColab.tip")}</p>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <Cloud className="h-4 w-4 text-[var(--geist-blue)]" />
              <span>{t("loraColab.title")}</span>
            </CardTitle>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void onFetchColabModels(effectiveSession)}
              >
                <Download className="h-3.5 w-3.5" />
                <span>{t("lora.trainFetchBtn")}</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void onSyncColab(effectiveSession)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("lora.trainSyncBtn")}</span>
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void onLaunchTrain(effectiveSession, effectiveVram, resume)}
              >
                <Play className="h-3.5 w-3.5" />
                <span>{t("lora.trainStartBtn")}</span>
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <Input
              value={sessionName}
              onChange={(e) => setSessionName(e.currentTarget.value)}
              placeholder={readiness?.sessionName || "comfy-l4"}
              aria-label={t("loraColab.selectSession")}
              className="w-52 font-mono"
            />
            <div className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">
              <Switch
                checked={resume}
                onCheckedChange={setResume}
                aria-label={t("loraColab.resumeSwitch")}
              />
              <span>{t("loraColab.resumeSwitch")}</span>
            </div>
          </div>

          <div className="lora-colab-deploy-box">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{t("loraColab.deploySectionTitle")}</span>
              <span className="text-[11px] text-[var(--fg-muted)]">
                {readiness && readiness.remoteCheckpoints.length > 0
                  ? t("loraColab.deployCountHint", { count: readiness.remoteCheckpoints.length })
                  : t("loraColab.deployEmptyHint")}
              </span>
            </div>
            {readiness && readiness.remoteCheckpoints.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                <Select value={selectedCheckpoint} onValueChange={setSelectedCheckpoint}>
                  <SelectTrigger
                    aria-label={t("loraColab.deployCheckpointLabel")}
                    className="w-64 font-mono"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__latest__">{t("loraColab.deployAutoLatest")}</SelectItem>
                    {readiness.remoteCheckpoints.map((ckpt) => (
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
                  onClick={() => void onSyncColab(effectiveSession)}
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>{t("loraColab.deploy")}</span>
                </Button>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
