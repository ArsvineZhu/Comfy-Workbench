import { Download, KeyRound, ShieldCheck } from "lucide-react";
import type { ComputePreflightResponse, ComputeStatusSummary } from "@/api/compute";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";

interface ComputeOverviewCardProps {
  preflight: ComputePreflightResponse | null;
  status: ComputeStatusSummary | null;
  colabCount: number;
  busy: boolean;
  jobRunning: boolean;
  onAuthAction: (authenticated: boolean) => void;
  onCreateSshKey: () => void;
  onFetchModels: () => void;
}

export function ComputeOverviewCard({
  preflight,
  status,
  colabCount,
  busy,
  jobRunning,
  onAuthAction,
  onCreateSshKey,
  onFetchModels,
}: ComputeOverviewCardProps) {
  const { t } = useI18n();
  const authOk = preflight?.googleAuth.authenticated ?? false;

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)]">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <CardTitle>{t("compute.overviewTitle")}</CardTitle>
        </div>
        <Badge variant={authOk && preflight?.sshKey.ready ? "green" : "amber"}>
          {preflight === null ? t("common.checking") : authOk && preflight.sshKey.ready ? t("compute.envReady") : t("compute.envPending")}
        </Badge>
      </CardHeader>
      <CardContent className="p-0">
        <div className="grid grid-cols-1 divide-y divide-[var(--border-hairline)] sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0">
          <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
            <div className="space-y-1 min-w-0">
              <div className="text-[11px] text-[var(--fg-secondary)]">{t("compute.googleAccount")}</div>
              <Badge variant={authOk ? "green" : "amber"}>
                {authOk ? t("compute.authorized") : t("compute.notLoggedIn")}
              </Badge>
            </div>
            <Button
              size="sm"
              variant={authOk ? "ghost" : "primary"}
              disabled={busy}
              onClick={() => onAuthAction(authOk)}
            >
              <KeyRound className="h-3 w-3" />
              {authOk ? t("compute.switchAccount") : t("compute.login")}
            </Button>
          </div>

          <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
            <div className="space-y-1 min-w-0">
              <div className="text-[11px] text-[var(--fg-secondary)]">{t("compute.sshKey")}</div>
              <Badge variant={preflight?.sshKey.ready ? "green" : "amber"}>
                {preflight?.sshKey.ready ? t("compute.sshReady") : t("compute.sshMissing")}
              </Badge>
            </div>
            {!preflight?.sshKey.ready ? (
              <Button size="sm" variant="secondary" disabled={busy} onClick={onCreateSshKey}>
                {t("compute.generateKey")}
              </Button>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
            <div className="space-y-1 min-w-0">
              <div className="text-[11px] text-[var(--fg-secondary)]">{t("compute.colabRuntime")}</div>
              <div className="flex flex-wrap items-center gap-1 tabular-mono">
                <Badge variant={colabCount > 0 ? "green" : "outline"}>
                  {colabCount > 0 ? t("compute.onlineCount", { count: colabCount }) : t("compute.onDemand")}
                </Badge>
                {status?.colabUsage ? <Badge variant="outline">{status.colabUsage.balance.toFixed(1)} CU</Badge> : null}
                {status?.colabUsage?.estimatedHours !== undefined ? (
                  <Badge variant="blue">{status.colabUsage.estimatedHours} h</Badge>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 px-4 py-3 text-xs">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-1 text-[11px] text-[var(--fg-secondary)]">
                <span>{t("compute.baseModels")}</span>
                <InfoTip text={t("compute.fetchModelsTip")} />
              </div>
              <span className="block text-[11px] text-[var(--fg-muted)]">
                {status?.colabUsage
                  ? t("compute.driveRate", {
                      rate: status.colabUsage.rateHourly.toFixed(2),
                      assignments: status.colabUsage.activeAssignments,
                    })
                  : t("compute.driveCache")}
              </span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || jobRunning || !authOk}
              onClick={onFetchModels}
            >
              <Download className="h-3 w-3" />
              {t("compute.fetchModels")}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
