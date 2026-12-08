import { Loader2, Terminal } from "lucide-react";
import { isJobActiveStatus, type JobSnapshot } from "@/api/system";
import { JobStatusBadge } from "@/components/JobStatusBadge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

interface ActiveJobBannerProps {
  job: JobSnapshot;
  onOpenConsole: () => void;
  className?: string;
}

export function ActiveJobBanner({ job, onOpenConsole, className }: ActiveJobBannerProps) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2 text-xs",
        className,
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isJobActiveStatus(job.status) ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--geist-blue)] shrink-0" />
        ) : (
          <Terminal className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
        )}
        <span className="truncate font-medium text-[var(--fg-primary)]">{job.label}</span>
        <JobStatusBadge status={job.status} />
      </div>
      <Button size="sm" variant="secondary" onClick={onOpenConsole}>
        <Terminal className="h-3 w-3" />
        {t("job.openConsole")}
      </Button>
    </div>
  );
}
