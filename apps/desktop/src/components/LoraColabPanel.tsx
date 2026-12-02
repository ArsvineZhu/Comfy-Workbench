import { useEffect, useState } from "react";
import { CloudUpload, PackageCheck, Play, Rocket, Wrench } from "lucide-react";
import type { ComfyInstance, JobSnapshot, LoraPlan } from "@/api/types";
import { JobLogPanel } from "@/components/JobLogPanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";

interface LoraColabPanelProps {
  projectName: string;
  preset: "lora" | "locon";
  targetSteps: number;
  planSummary: LoraPlan | null;
  colabInstances: ComfyInstance[];
  activeJob: JobSnapshot | null;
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
  onCopyLog: (text: string) => void;
}

export function LoraColabPanel({
  preset,
  targetSteps,
  planSummary,
  colabInstances,
  activeJob,
  onTriggerAction,
  onCancelJob,
  onCopyLog,
}: LoraColabPanelProps) {
  const [session, setSession] = useState("comfy-l4");
  const [resume, setResume] = useState(false);
  const [checkpointName, setCheckpointName] = useState("");

  useEffect(() => {
    const first = colabInstances[0]?.name;
    if (first && !colabInstances.some((i) => i.name === session)) {
      setSession(first);
    }
  }, [colabInstances, session]);

  const trimmedSession = session.trim();
  const jobRunning = activeJob?.status === "running";

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap">
        <div className="flex items-center gap-2">
          <Rocket className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <CardTitle>Colab 云端训练与部署</CardTitle>
          <InfoTip text="按顺序执行：1 推送已准备好的数据集到 Colab 2 初始化 kohya/lycoris 训练环境 3 启动训练 4 将权重部署到 ComfyUI。" />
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
        <div className="grid gap-3 md:grid-cols-3">
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">目标 Colab 会话</label>
            <div className="flex gap-1.5">
              {colabInstances.length > 0 ? (
                <Select value={colabInstances.some((c) => c.name === session) ? session : "__custom__"} onValueChange={(val) => val !== "__custom__" && setSession(val)}>
                  <SelectTrigger className="w-36 shrink-0">
                    <SelectValue placeholder="选择会话" />
                  </SelectTrigger>
                  <SelectContent>
                    {colabInstances.map((inst) => (
                      <SelectItem key={inst.name} value={inst.name}>
                        {inst.name}
                      </SelectItem>
                    ))}
                    <SelectItem value="__custom__">自定义</SelectItem>
                  </SelectContent>
                </Select>
              ) : null}
              <Input value={session} onChange={(e) => setSession(e.target.value)} placeholder="comfy-l4" />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">部署权重文件名</label>
            <Input
              value={checkpointName}
              onChange={(e) => setCheckpointName(e.target.value)}
              placeholder="留空则部署最新权重"
            />
          </div>

          <div className="flex items-end justify-between rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-1.5">
            <span className="text-xs text-[var(--fg-secondary)]">从断点续训</span>
            <Switch checked={resume} onCheckedChange={setResume} />
          </div>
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
            variant="primary"
            disabled={!trimmedSession || jobRunning}
            onClick={() =>
              onTriggerAction("train", {
                session: trimmedSession,
                preset,
                targetSteps: Number.isFinite(targetSteps) && targetSteps > 0 ? targetSteps : null,
                resume,
              })
            }
          >
            <Play className="h-3.5 w-3.5" />
            启动 Colab 训练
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

        {activeJob && activeJob.kind.startsWith("lora-") ? (
          <JobLogPanel job={activeJob} onCancel={onCancelJob} onCopy={onCopyLog} />
        ) : null}
      </CardContent>
    </Card>
  );
}
