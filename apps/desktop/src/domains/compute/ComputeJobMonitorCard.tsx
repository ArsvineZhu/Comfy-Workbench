import { useState } from "react";
import { Check, Send, ShieldAlert, Square, Terminal, X } from "lucide-react";
import type { JobView } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  JobProgressBar,
  JobStatusBadge,
} from "../../ui";
import { isRiskProtectedApprovalJob, isTerminalJobStatus } from "./computeTypes";

export interface ComputeJobMonitorCardProps {
  readonly job: JobView;
  readonly logLines: readonly string[];
  readonly busy: boolean;
  readonly onApprove: (jobId: string) => Promise<void>;
  readonly onReject: (jobId: string) => Promise<void>;
  readonly onReplyInput: (jobId: string, value: string) => Promise<void>;
  readonly onCancel: (jobId: string) => Promise<void>;
  readonly onDismiss: () => void;
}

export function ComputeJobMonitorCard({
  job,
  logLines,
  busy,
  onApprove,
  onReject,
  onReplyInput,
  onCancel,
  onDismiss,
}: ComputeJobMonitorCardProps) {
  const { t } = useI18n();
  const [replyText, setReplyText] = useState("");
  const terminal = isTerminalJobStatus(job.status);

  return (
    <Card data-testid="compute-job-monitor">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Terminal className="h-4 w-4 text-[var(--geist-blue)]" />
            <CardTitle className="text-xs">{job.label}</CardTitle>
            <JobStatusBadge status={job.status} />
            <span className="font-mono text-[11px] text-[var(--fg-muted)]">{job.kind}</span>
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
                <span>{t("common.close")}</span>
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-2.5 text-xs">
        <JobProgressBar job={job} />

        {isRiskProtectedApprovalJob(job) ? (
          <div className="compute-approval-banner">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-[var(--geist-amber)]" />
              <span className="font-medium">{t("prompt.approval.title")}</span>
              <Badge variant="amber">{t("compute.protectedAction")}</Badge>
            </div>
            <div className="flex items-center gap-1.5">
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
          <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
            <p className="font-medium">{job.pendingPrompt.title}</p>
            <div className="flex items-center gap-2">
              <Input
                type={job.pendingPrompt.secret ? "password" : "text"}
                value={replyText}
                onChange={(e) => setReplyText(e.currentTarget.value)}
                placeholder={t("compute.jobReplyPlaceholder")}
                aria-label={t("compute.jobReplyPlaceholder")}
              />
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !replyText.trim()}
                onClick={() => {
                  const val = replyText.trim();
                  setReplyText("");
                  void onReplyInput(job.id, val);
                }}
              >
                <Send className="h-3.5 w-3.5" />
                <span>{t("common.confirm")}</span>
              </Button>
            </div>
          </div>
        ) : null}

        {job.error ? (
          <div className="rounded-md bg-[var(--geist-red-soft)] px-2.5 py-1.5 text-[var(--geist-red)]">
            {job.error.code}: {job.error.message}
          </div>
        ) : null}

        {logLines.length > 0 ? (
          <div className="compute-log-tail">
            {logLines.slice(-60).map((line, index) => (
              <div key={`${index}-${line.slice(0, 16)}`}>{line}</div>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
