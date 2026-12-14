import { useState } from "react";
import type { JobOutputLine, JobView } from "@comfy-workbench/protocol";
import { Check, ShieldAlert, Square, Terminal, X } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Input, JobProgressBar, JobStatusBadge } from "../../ui";
import { isRiskProtectedApprovalJob, isTerminalJobStatus, tx } from "./computeTypes";

interface ComputeJobMonitorCardProps {
  readonly job: JobView;
  readonly lines: readonly JobOutputLine[];
  readonly busy: boolean;
  readonly onApprove: (jobId: string) => Promise<void>;
  readonly onReject: (jobId: string) => Promise<void>;
  readonly onSubmitPromptInput: (jobId: string, promptId: string | undefined, value: string) => Promise<void>;
  readonly onCancel: (jobId: string) => Promise<void>;
  readonly onDismiss: () => void;
}

export function ComputeJobMonitorCard({
  job,
  lines,
  busy,
  onApprove,
  onReject,
  onSubmitPromptInput,
  onCancel,
  onDismiss,
}: ComputeJobMonitorCardProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [promptInput, setPromptInput] = useState("");
  const awaitingApproval = isRiskProtectedApprovalJob(job);
  const terminal = isTerminalJobStatus(job.status);

  const handlePromptSend = async () => {
    if (!promptInput.trim()) {
      return;
    }
    await onSubmitPromptInput(job.id, job.pendingPrompt?.promptId, promptInput.trim());
    setPromptInput("");
  };

  return (
    <Card className="p-3.5 space-y-3" data-testid="compute-job-monitor">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Terminal className="h-4 w-4 text-[var(--geist-blue)]" />
          <span className="text-xs font-semibold">{job.label || job.kind}</span>
          <JobStatusBadge status={job.status} />
          <Badge variant="outline">{job.domain}</Badge>
          <code className="font-mono text-[11px] text-[var(--fg-muted)]">{job.id}</code>
        </div>
        <div className="flex items-center gap-1.5">
          {!terminal ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void onCancel(job.id)}
            >
              <Square className="h-3 w-3" />
              <span>{t("common.cancel")}</span>
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={onDismiss}>
              <X className="h-3.5 w-3.5" />
              <span>{t("common.close")}</span>
            </Button>
          )}
        </div>
      </div>
      {awaitingApproval ? (
        <div className="compute-approval-banner" role="alert">
          <div className="flex items-start gap-2 text-xs">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
            <div>
              <div className="font-semibold">
                {tx(locale, "受保护高风险作业待所有者批准 (RiskProtected)", "RiskProtected Operation Awaiting Approval")}
              </div>
              <div className="text-[11px] text-[var(--fg-secondary)]">
                {tx(
                  locale,
                  `作业 ${job.kind} 已由权限门禁挂起，批准后方可执行云端或网络资源分配。`,
                  `Job ${job.kind} was gated by RiskProtected policy. Approve to start execution.`,
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void onReject(job.id)}
            >
              <X className="h-3.5 w-3.5" />
              <span>{t("agent.reject")}</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void onApprove(job.id)}
            >
              <Check className="h-3.5 w-3.5" />
              <span>{t("agent.approve")}</span>
            </Button>
          </div>
        </div>
      ) : null}
      {job.status === "waitingInput" && job.pendingPrompt ? (
        <div className="space-y-2 rounded-md border border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] p-3 text-xs">
          <div className="font-semibold">{job.pendingPrompt.title}</div>
          <p className="text-[11px] text-[var(--fg-secondary)]">{job.pendingPrompt.message}</p>
          <div className="flex items-center gap-2">
            <Input
              type={job.pendingPrompt.secret ? "password" : "text"}
              value={promptInput}
              onChange={(e) => setPromptInput(e.currentTarget.value)}
              placeholder={tx(locale, "输入响应内容…", "Enter interactive reply…")}
              aria-label={job.pendingPrompt.title}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !promptInput.trim()}
              onClick={() => void handlePromptSend()}
            >
              {t("common.confirm")}
            </Button>
          </div>
        </div>
      ) : null}
      <JobProgressBar job={job} />
      {job.error ? (
        <div className="rounded-md border border-[var(--geist-red)] bg-[var(--geist-red-soft)] px-3 py-2 text-xs text-[var(--geist-red)]">
          [{job.error.code}] {job.error.message ?? job.error.code} (trace: {job.error.traceId})
        </div>
      ) : null}
      {lines.length > 0 ? (
        <pre className="compute-log-tail">
          {lines.map((line) => `${line.line}\n`).join("")}
        </pre>
      ) : null}
    </Card>
  );
}
