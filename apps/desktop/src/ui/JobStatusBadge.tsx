import type { JobStatus } from "@comfy-workbench/protocol";
import { useI18n, type MessageKey } from "@/infra/i18n";

const STATUS_LABEL_KEYS: Readonly<Record<JobStatus, MessageKey>> = {
  queued: "job.status.queued",
  awaitingApproval: "job.status.awaitingApproval",
  running: "job.status.running",
  waitingInput: "job.status.waitingInput",
  succeeded: "job.status.succeeded",
  failed: "job.status.failed",
  cancelled: "job.status.cancelled",
  interrupted: "run.state.interrupted",
};
import { Badge, type BadgeProps } from "./badge";

const STATUS_VARIANTS: Readonly<Record<JobStatus, BadgeProps["variant"]>> = {
  queued: "outline",
  awaitingApproval: "amber",
  running: "blue",
  waitingInput: "amber",
  succeeded: "green",
  failed: "red",
  cancelled: "default",
  interrupted: "amber",
};

export function JobStatusBadge({
  status,
  className,
}: {
  readonly status: JobStatus;
  readonly className?: string;
}) {
  const { t } = useI18n();
  return (
    <Badge variant={STATUS_VARIANTS[status] ?? "default"} className={className}>
      {t(STATUS_LABEL_KEYS[status])}
    </Badge>
  );
}
