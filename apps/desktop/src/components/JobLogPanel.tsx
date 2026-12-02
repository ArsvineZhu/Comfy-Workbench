import { useEffect, useRef } from "react";
import { Copy, Square, Terminal } from "lucide-react";
import type { JobSnapshot } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface JobLogPanelProps {
  job: JobSnapshot | null;
  onCancel?: (jobId: string) => void;
  onCopy?: (text: string) => void;
}

export function JobLogPanel({ job, onCancel, onCopy }: JobLogPanelProps) {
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
