import type { JobSummary } from "@/api/types";
import { Badge } from "@/components/ui/badge";

type JobStatus = JobSummary["status"];

const STATUS_META: Record<JobStatus, { variant: "blue" | "green" | "amber" | "red"; label: string }> = {
  running: { variant: "blue", label: "运行中" },
  succeeded: { variant: "green", label: "已完成" },
  cancelled: { variant: "amber", label: "已取消" },
  failed: { variant: "red", label: "失败" },
};

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const meta = STATUS_META[status];
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}
