import { useEffect, useState } from "react";
import { ChevronDown, CloudUpload, Loader2, PackageCheck, Play, Rocket, Wrench } from "lucide-react";
import type { ComfyInstance, GpuPreset, JobSnapshot, LoraColabReadiness, LoraPlan } from "@/api/types";
import { JobLogPanel } from "@/components/JobLogPanel";
import { LoraReadinessBar } from "@/components/LoraReadinessBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";

interface LoraColabPanelProps {
  projectName: string;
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

  useEffect(() => {
    const first = readiness?.session ?? colabInstances[0]?.name;
    if (first && !customSession && !colabInstances.some((i) => i.name === session)) {
      setSession(first);
    }
  }, [colabInstances, customSession, readiness?.session, session]);

  const trimmedSession = session.trim();
  const jobRunning = activeJob?.status === "running";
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
            <Button
              size="sm"
              variant="primary"
              disabled={jobRunning}
              onClick={() =>
                onAutoTrain({
                  gpu,
                  session: trimmedSession || undefined,
                  preset,
                  targetSteps: parsedSteps,
                  resume,
                })
              }
            >
              {jobRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              一键云端训练
            </Button>

            <div className="flex items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-1.5">
              <span className="text-[11px] text-[var(--fg-secondary)]">从断点续训</span>
              <Switch checked={resume} onCheckedChange={setResume} />
            </div>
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
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!trimmedSession || jobRunning}
                  onClick={() => onTriggerAction("push", { session: trimmedSession, preset })}
                >
                  <CloudUpload className="h-3.5 w-3.5" />
                  推送数据集
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!trimmedSession || jobRunning}
                  onClick={() => onTriggerAction("setup", { session: trimmedSession })}
                >
                  <Wrench className="h-3.5 w-3.5" />
                  初始化环境
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!trimmedSession || jobRunning}
                  onClick={() =>
                    onTriggerAction("train", {
                      session: trimmedSession,
                      preset,
                      targetSteps: parsedSteps,
                      resume,
                    })
                  }
                >
                  <Play className="h-3.5 w-3.5" />
                  仅启动训练
                </Button>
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
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>

        {activeJob && activeJob.kind.startsWith("lora-") ? (
          <JobLogPanel job={activeJob} onCancel={onCancelJob} onSubmitInput={onSubmitInput} onCopy={onCopyLog} />
        ) : null}
      </CardContent>
    </Card>
  );
}
