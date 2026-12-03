import { useEffect, useState } from "react";
import { ChevronDown, CloudUpload, Loader2, PackageCheck, Play, Rocket, Wrench } from "lucide-react";
import type { ComfyInstance, GpuPreset, JobSnapshot, LoraColabReadiness, LoraPlan } from "@/api/types";
import { JobLogPanel } from "@/components/JobLogPanel";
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
  onCancelJob: (jobId: string) => void;
  onSubmitInput?: (jobId: string, text?: string) => void;
  onCopyLog: (text: string) => void;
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
  onTriggerAction,
  onCancelJob,
  onSubmitInput,
  onCopyLog,
}: LoraColabPanelProps) {
  const [session, setSession] = useState("comfy-l4");
  const [customSession, setCustomSession] = useState(false);
  const [resume, setResume] = useState(false);
  const [checkpointName, setCheckpointName] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [confirmMode, setConfirmMode] = useState<"auto" | "train" | null>(null);

  useEffect(() => {
    const first = readiness?.session ?? colabInstances[0]?.name;
    if (first && !customSession && !colabInstances.some((i) => i.name === session)) {
      setSession(first);
    }
  }, [colabInstances, customSession, readiness?.session, session]);

  const trimmedSession = session.trim();
  const jobRunning = activeJob?.status === "running";
  const remoteTrainRunning = Boolean(readiness?.remote?.trainRunning);
  const parsedSteps = Number.isFinite(targetSteps) && targetSteps > 0 ? targetSteps : null;

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap">
        <div className="flex items-center gap-2">
          <Rocket className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <CardTitle>Colab 云端训练与部署</CardTitle>
          <InfoTip text="一键云端训练会自动检查会话与 Google Drive、同步训练集与环境、启动独立后台训练进程（断线自动重连，显存不足时自动暂停 ComfyUI 并在完成后恢复），最后部署生成权重。" />
        </div>
        {planSummary ? (
          <div className="flex flex-wrap items-center gap-1.5 tabular-mono">
            <Badge variant="outline">图像 {planSummary.imageCount}</Badge>
            <Badge variant="outline">Batch {planSummary.batchSize}</Badge>
            <Badge variant="outline">Epochs {planSummary.maxTrainEpochs}</Badge>
            {planSummary.networkDim != null && planSummary.networkAlpha != null ? (
              <Badge variant="outline">
                Dim {planSummary.networkDim}/{planSummary.networkAlpha}
              </Badge>
            ) : null}
            {planSummary.maskedLoss ? <Badge variant="amber">水印蒙版屏蔽</Badge> : null}
            <Badge variant="blue">总步数 {planSummary.totalSteps}</Badge>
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
            <ActionTip
              text={
                remoteTrainRunning
                  ? "检测到该会话已有训练在后台运行，请优先点击上方「接管远端日志」；再次启动新训练会覆盖现有日志。"
                  : "自动准备会话与 Drive、同步训练集与环境、启动独立后台训练，并在完成后自动部署权重。"
              }
            >
              <Button
                size="sm"
                variant="primary"
                disabled={jobRunning}
                onClick={() => setConfirmMode("auto")}
              >
                {jobRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                一键云端训练
              </Button>
            </ActionTip>

            <ActionTip text="开启后会从 Google Drive 最近保存的检查点状态续训，首次训练保持关闭">
              <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5">
                <span className="text-[11px] text-[var(--fg-secondary)]">从断点续训</span>
                <Switch checked={resume} onCheckedChange={setResume} />
              </div>
            </ActionTip>
          </div>

          <div className="flex items-center gap-1.5">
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
                  <SelectValue placeholder="选择会话" />
                </SelectTrigger>
                <SelectContent>
                  {colabInstances.map((inst) => (
                    <SelectItem key={inst.name} value={inst.name}>
                      {inst.name}
                    </SelectItem>
                  ))}
                  <SelectItem value="__custom__">自定义会话</SelectItem>
                </SelectContent>
              </Select>
            ) : null}
            {colabInstances.length === 0 || customSession ? (
              <Input value={session} onChange={(e) => setSession(e.target.value)} placeholder="comfy-l4" className="w-32" />
            ) : null}
          </div>
        </div>

        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex w-full items-center justify-between rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-1.5 text-[11px] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] cursor-pointer"
            >
              <span>分步控制与手动部署</span>
              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""}`} />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-2 space-y-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3">
              <div className="space-y-1">
                <label className="text-[11px] text-[var(--fg-secondary)]">指定部署权重文件名</label>
                <Input
                  value={checkpointName}
                  onChange={(e) => setCheckpointName(e.target.value)}
                  placeholder="留空则部署最新权重"
                  className="max-w-sm tabular-mono"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <ActionTip text="分块增量同步 02_prepared 中的图像与标签到 Colab 和 Drive，已同步且未改动的文件自动跳过">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!trimmedSession || jobRunning}
                    onClick={() => onTriggerAction("push", { session: trimmedSession, preset })}
                  >
                    <CloudUpload className="h-3.5 w-3.5" />
                    推送数据集
                  </Button>
                </ActionTip>
                <ActionTip text="在 Colab 会话内安装或校验 sd-scripts、LyCORIS 及训练依赖环境">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!trimmedSession || jobRunning}
                    onClick={() => onTriggerAction("setup", { session: trimmedSession })}
                  >
                    <Wrench className="h-3.5 w-3.5" />
                    初始化环境
                  </Button>
                </ActionTip>
                <ActionTip text="仅触发远端独立训练并实时回传日志，训练完成后需手动点击「部署权重到 ComfyUI」">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!trimmedSession || jobRunning}
                    onClick={() => setConfirmMode("train")}
                  >
                    <Play className="h-3.5 w-3.5" />
                    仅启动训练
                  </Button>
                </ActionTip>
                <ActionTip text="将训练好的 LoRA 权重同步到云端 ComfyUI 的 loras 目录（留空默认选取最新文件）">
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
                    部署权重到 ComfyUI
                  </Button>
                </ActionTip>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>

        {activeJob && activeJob.kind.startsWith("lora-") ? (
          <JobLogPanel job={activeJob} onCancel={onCancelJob} onSubmitInput={onSubmitInput} onCopy={onCopyLog} />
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
            ? "检测到云端训练正在运行"
            : confirmMode === "auto"
              ? "确认启动一键云端训练？"
              : "确认仅启动云端训练？"
        }
        description={
          remoteTrainRunning
            ? `会话 ${trimmedSession || readiness?.session || `comfy-${gpu.toLowerCase()}`} 当前已有远端训练进程在运行。\n\n继续启动新训练会覆盖远程 train.log 并可能导致 GPU 显存冲突。如需查看当前训练进度，请取消并点击上方「接管远端日志」。`
            : confirmMode === "auto"
              ? `将在 ${trimmedSession || `自动分配 ${gpu}`} 会话执行完整流程（同步工具链与数据集、环境校验、${preset.toUpperCase()} 训练、${resume ? "从断点续训" : "从头训练"}，并在结束后自动部署权重）。\n\n训练运行在独立的活跃 Colab Jupyter 内核（busy）中，由 Colab 活跃度检测维持存活；关闭本软件或电脑不依赖本地轮询。超过约 90 分钟的纯离线后台持续运行取决于 Colab 订阅等级（Pro+ 后台执行）与抢占策略，Drive 定期检查点支持按精确轮次自动续训。`
              : `将在会话 ${trimmedSession} 启动独立活跃 Colab 内核执行 ${preset.toUpperCase()} 训练（${resume ? "从断点续训" : "从头训练"}）。\n\n训练期间内核保持 busy 状态以配合 Colab 活跃度保活，不依赖保持本软件开启；长时离线运行仍受 Colab 订阅等级（Pro+ 后台执行）与抢占策略影响。该操作不会自动同步最新本地数据集或部署权重，完成后请手动点击「部署权重到 ComfyUI」。`
        }
        confirmLabel={
          remoteTrainRunning
            ? confirmMode === "auto"
              ? "仍要启动新训练"
              : "仍要启动"
            : confirmMode === "auto"
              ? "开始训练"
              : "启动训练"
        }
        onConfirm={() => {
          if (confirmMode === "auto") {
            onAutoTrain({
              gpu,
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
