import { useEffect, useRef } from "react";
import { Copy, ExternalLink, KeyRound, Square, Terminal } from "lucide-react";
import { openExternalUrl } from "@/api/client";
import type { JobSnapshot } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface JobLogPanelProps {
  job: JobSnapshot | null;
  onCancel?: (jobId: string) => void;
  onCopy?: (text: string) => void;
  onSubmitInput?: (jobId: string, text?: string) => void;
}

export function JobLogPanel({ job, onCancel, onCopy, onSubmitInput }: JobLogPanelProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [job?.lines.length, job?.status]);

  if (!job) {
    return null;
  }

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
            <Button size="sm" variant="ghost" onClick={() => onCopy(job.lines.join("\n"))}>
              <Copy className="h-3 w-3" />
              复制日志
            </Button>
          ) : null}
          {job.status === "running" && onCancel ? (
            <Button size="sm" variant="destructive" onClick={() => onCancel(job.id)}>
              <Square className="h-3 w-3" />
              停止
            </Button>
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
    </Card>
  );
}
