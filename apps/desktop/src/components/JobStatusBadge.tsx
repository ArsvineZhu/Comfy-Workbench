import type { JobSummary } from "@/api/system";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n";

type JobStatus = JobSummary["status"];

const STATUS_META: Record<JobStatus, { variant: "blue" | "green" | "amber" | "red"; labelKey: MessageKey }> = {
  running: { variant: "blue", labelKey: "job.status.running" },
  succeeded: { variant: "green", labelKey: "job.status.succeeded" },
  cancelled: { variant: "amber", labelKey: "job.status.cancelled" },
  failed: { variant: "red", labelKey: "job.status.failed" },
};

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const { t } = useI18n();
  const meta = STATUS_META[status];
  return <Badge variant={meta.variant}>{t(meta.labelKey)}</Badge>;
}
