import type { JobStatus } from "@comfy-workbench/protocol";
import { useI18n } from "@/infra/i18n";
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
  const labelKey = status === "interrupted" ? "run.state.interrupted" : `job.status.${status}`;
  return (
    <Badge variant={STATUS_VARIANTS[status] ?? "default"} className={className}>
      {t(labelKey)}
    </Badge>
  );
}
