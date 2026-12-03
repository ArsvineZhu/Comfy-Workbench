import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, KeyRound, Square, Terminal } from "lucide-react";
import { openExternalUrl } from "@/api/client";
import type { JobSnapshot } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ActionTip } from "@/components/ui/tooltip";
import { formatEta, parseTrainProgress } from "@/lib/trainProgress";

interface JobLogPanelProps {
  job: JobSnapshot | null;
  onCancel?: (jobId: string) => void;
  onCopy?: (text: string) => void;
  onSubmitInput?: (jobId: string, text?: string) => void;
}

export function JobLogPanel({ job, onCancel, onCopy, onSubmitInput }: JobLogPanelProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [confirmStopOpen, setConfirmStopOpen] = useState(false);

  useEffect(() => {
    const el = boxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [job?.lines.length, job?.status]);

  useEffect(() => {
    if (job?.status !== "running") {
      setConfirmStopOpen(false);
    }
  }, [job?.id, job?.status]);

  const isTrainJob = job?.kind === "lora-train-attach" || job?.kind === "lora-auto-train" || job?.kind === "lora-train";

  const trainProgress = useMemo(
    () => (isTrainJob ? parseTrainProgress(job?.lines ?? []) : null),
    [isTrainJob, job?.lines],
  );

  if (!job) {
    return null;
  }

  const stopTitle =
    job.kind === "lora-train-attach"
      ? "确认中止远端训练？"
      : isTrainJob
        ? "确认中止云端训练？"
        : "确认停止当前任务？";

  const stopDescription =
    job.kind === "lora-train-attach"
      ? "点击确认会向 Colab 上的训练进程发送 SIGTERM 并提前中止训练，随后将已保存的检查点同步回 Google Drive。\n\n接管时已关联活跃训练内核（busy）维持 Colab 活跃度保活；若仅需退出日志界面并在远端继续运行，请点击取消后关闭窗口。纯离线长时运行仍受 Colab 订阅等级（Pro+ 后台执行）与抢占策略影响，Drive 检查点支持按精确轮次续训。"
      : isTrainJob
        ? "点击确认会向 Colab 训练进程发送 SIGTERM 并提前中止训练，随后等待检查点同步至 Google Drive。\n\n训练运行在独立活跃 Jupyter 内核（busy）中，关闭本软件不依赖本地轮询；长时间纯离线后台执行受 Colab 订阅等级（Pro+ 后台执行）与抢占策略影响，Drive 定期检查点支持按精确轮次自动续训。"
        : `确定要请求停止后台任务「${job.label}」吗？正在执行的操作可能不会立即回滚。`;

  const badgeVariant =
    job.status === "running"
      ? "blue"
      : job.status === "succeeded"
        ? "green"
        : job.status === "cancelled"
          ? "amber"
          : "red";

  const statusText =
    job.status === "running"
      ? "运行中"
      : job.status === "succeeded"
        ? "已完成"
        : job.status === "cancelled"
          ? "已取消"
          : "失败";

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
          <CardTitle className="truncate">{job.label}</CardTitle>
          <Badge variant={badgeVariant}>{statusText}</Badge>
        </div>
        <div className="flex items-center gap-1.5">
          {onCopy && job.lines.length > 0 ? (
            <ActionTip text="将当前完整任务日志复制到剪贴板">
              <Button size="sm" variant="ghost" onClick={() => onCopy(job.lines.join("\n"))}>
                <Copy className="h-3 w-3" />
                复制日志
              </Button>
            </ActionTip>
          ) : null}
          {job.status === "running" && onCancel ? (
            <ActionTip
              text={
                isTrainJob
                  ? "向 Colab 训练进程发送 SIGTERM 并提前中止训练，等待现有检查点同步至 Drive。训练由独立活跃内核（busy）维持存活，关闭软件后远端继续运行，离线时长受 Colab 订阅与抢占策略影响。"
                  : "请求取消当前正在执行的后台任务"
              }
            >
              <Button size="sm" variant="destructive" onClick={() => setConfirmStopOpen(true)}>
                <Square className="h-3 w-3" />
                {isTrainJob ? "中止训练" : "停止"}
              </Button>
            </ActionTip>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {job.status === "running" && job.waitingInput ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--geist-amber)]/35 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs">
            <div className="flex items-center gap-2 min-w-0 text-[var(--fg-primary)]">
              <KeyRound className="h-3.5 w-3.5 text-[var(--geist-amber)] shrink-0" />
              <span className="truncate">{job.inputPrompt || "请在浏览器中完成 Google Drive 授权后继续"}</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {job.actionUrl ? (
                <Button size="sm" variant="secondary" onClick={() => void openExternalUrl(job.actionUrl ?? "")}>
                  <ExternalLink className="h-3 w-3" />
                  打开授权页面
                </Button>
              ) : null}
              {onSubmitInput ? (
                <Button size="sm" variant="primary" onClick={() => onSubmitInput(job.id, "\n")}>
                  我已完成授权，继续
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
        {job.error ? (
          <div className="border-b border-[var(--geist-red)]/30 bg-[var(--geist-red-soft)] px-3 py-1.5 text-[11px] text-[var(--geist-red)]">
            {job.error}
          </div>
        ) : null}
        {trainProgress ? (
          <div className="space-y-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 tabular-mono">
                {trainProgress.currentEpoch !== null ? (
                  <Badge variant="blue">
                    Epoch {trainProgress.currentEpoch}
                    {trainProgress.totalEpochs ? `/${trainProgress.totalEpochs}` : ""}
                  </Badge>
                ) : null}
                <span className="font-medium text-[var(--fg-primary)]">
                  累计 {trainProgress.cumulativeStep}
                  {trainProgress.totalSteps > 0 ? ` / ${trainProgress.totalSteps}` : ""} 步
                  {trainProgress.totalSteps > 0 ? ` (${trainProgress.percent.toFixed(1)}%)` : ""}
                </span>
                {trainProgress.resumed ? (
                  <Badge variant="outline">断点续训 +{trainProgress.resumeBaseStep}</Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2 tabular-mono text-[var(--fg-secondary)]">
                {trainProgress.secPerIt !== null ? <span>{trainProgress.secPerIt.toFixed(2)}s/it</span> : null}
                {trainProgress.avrLoss !== null ? <span>loss {trainProgress.avrLoss.toFixed(4)}</span> : null}
                {trainProgress.etaSeconds !== null ? (
                  <span>剩余 {formatEta(trainProgress.etaSeconds)}</span>
                ) : null}
              </div>
            </div>
            {trainProgress.totalSteps > 0 ? (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-hairline)]">
                <div
                  className="h-full rounded-full bg-[var(--geist-blue)] transition-[width] duration-300"
                  style={{ width: `${trainProgress.percent.toFixed(1)}%` }}
                />
              </div>
            ) : null}
          </div>
        ) : null}
        <div
          ref={boxRef}
          className="max-h-52 overflow-y-auto bg-[var(--bg-app)] p-3 tabular-mono text-[11px] leading-relaxed text-[var(--fg-secondary)]"
        >
          {job.lines.length === 0 ? (
            <span className="text-[var(--fg-muted)]">等待日志输出...</span>
          ) : (
            job.lines.map((line, index) => (
              <div key={`${job.id}-${index}`} className="whitespace-pre-wrap break-words">
                {line}
              </div>
            ))
          )}
        </div>
      </CardContent>
      {onCancel ? (
        <ConfirmDialog
          open={confirmStopOpen}
          onOpenChange={setConfirmStopOpen}
          title={stopTitle}
          description={stopDescription}
          confirmLabel={isTrainJob ? "确认中止训练" : "确认停止"}
          variant="destructive"
          onConfirm={() => onCancel(job.id)}
        />
      ) : null}
    </Card>
  );
}
