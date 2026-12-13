import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ShieldCheck, X } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { notifyApiError, workbenchApi } from "@/api/http";
import { runtimeKeys } from "@/api/hubQueries";
import type { JobSummary } from "@/api/system";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useI18n } from "@/i18n";
import {
  accessLevelLabel,
  auditDecisionLabel,
  mediaPolicyLabel,
  resourceKindLabel,
  transportLabel,
} from "@/lib/agentLabels";
import type { NotifyErrorMeta } from "@/hooks/useBackendRuntime";
import "@/styles/components/AgentAccessPopover.css";

interface AgentAccessPopoverProps {
  online: boolean;
  jobs?: JobSummary[];
  onOpenSettings: () => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string, meta?: NotifyErrorMeta) => void;
}

function formatTtlCountdown(expiresAt: string | undefined, neverLabel: string, expiredLabel: string): string {
  if (!expiresAt) return neverLabel;
  const remainingMs = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return expiredLabel;
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function AgentAccessPopover({ online, jobs = [], onOpenSettings, onNotify }: AgentAccessPopoverProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const grantsQuery = useQuery({ ...agentQueries.grants(), enabled: online });
  const proposalsQuery = useQuery({ ...agentQueries.proposals("pending"), enabled: online });
  const auditQuery = useQuery({ ...agentQueries.audit(12), enabled: online && open });
  const tokensQuery = useQuery({ ...agentQueries.tokens(), enabled: online && open });

  const pendingApprovals = jobs.filter((job) => job.status === "awaitingApproval");
  const pendingProposals = proposalsQuery.data ?? [];
  const grants = grantsQuery.data ?? [];
  const auditEntries = auditQuery.data ?? [];
  const tokenNameById = new Map((tokensQuery.data ?? []).map((tok) => [tok.id, tok.name]));
  const attentionCount = pendingApprovals.length + pendingProposals.length;

  const showError = (err: unknown) => notifyApiError(onNotify, t, err);

  const approveMutation = useMutation({
    mutationFn: ({ jobId, approved }: { jobId: string; approved: boolean }) =>
      workbenchApi.jobs.approveJob(jobId, approved),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: runtimeKeys.jobs });
      onNotify(t(vars.approved ? "agent.approvedToast" : "agent.rejectedToast"));
    },
    onError: showError,
  });

  const revokeGrantMutation = useMutation({
    mutationFn: (grantId: string) => workbenchApi.auth.revokeGrant(grantId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.grants() });
      onNotify(t("agent.revokedGrant"));
    },
    onError: showError,
  });

  const revokeAllMutation = useMutation({
    mutationFn: () => workbenchApi.auth.revokeAllTokens(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
      onNotify(t("agent.revokeAllDone"));
    },
    onError: showError,
  });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="agent-access-pill" aria-label={t("agent.title")}>
          <ShieldCheck className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
          <span className="hidden md:inline">{t("agent.pillLabel")}</span>
          {attentionCount > 0 ? (
            <span className="agent-access-pill__badge">{attentionCount}</span>
          ) : grants.length > 0 ? (
            <span className="agent-access-pill__badge" data-tone="neutral">{grants.length}</span>
          ) : null}
          <ChevronDown className="h-3 w-3 text-[var(--fg-muted)]" />
        </button>
      </PopoverTrigger>

      <PopoverContent side="bottom" align="end" aria-label={t("agent.title")} className="agent-access-popover">
        <div className="agent-access-popover__header">
          <h2 className="agent-access-popover__title">{t("agent.title")}</h2>
          {pendingProposals.length > 0 ? (
            <Badge variant="amber">{t("agent.proposalsCount", { count: pendingProposals.length })}</Badge>
          ) : null}
        </div>

        {pendingApprovals.length > 0 ? (
          <section className="agent-access-popover__section">
            <div className="agent-access-popover__section-head">
              <span>{t("agent.approvalsTitle")}</span>
              <span>{pendingApprovals.length}</span>
            </div>
            {pendingApprovals.map((job) => (
              <div key={job.id} className="agent-access-popover__row">
                <div className="agent-access-popover__meta">
                  <span className="agent-access-popover__primary">{job.label}</span>
                  <span className="agent-access-popover__sub">{job.kind}</span>
                </div>
                <div className="agent-access-popover__actions">
                  <Button
                    size="icon-sm"
                    variant="primary"
                    aria-label={t("agent.approve")}
                    disabled={approveMutation.isPending}
                    onClick={() => approveMutation.mutate({ jobId: job.id, approved: true })}
                  >
                    <Check className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("agent.reject")}
                    disabled={approveMutation.isPending}
                    onClick={() => approveMutation.mutate({ jobId: job.id, approved: false })}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </section>
        ) : null}

        <section className="agent-access-popover__section">
          <div className="agent-access-popover__section-head">
            <span>{t("agent.grantsTitle")}</span>
            <span>{grants.length}</span>
          </div>
          {grants.length === 0 ? (
            <p className="agent-access-popover__empty">{t("agent.grantsEmpty")}</p>
          ) : (
            grants.slice(0, 8).map((grant) => (
              <div key={grant.id} className="agent-access-popover__row">
                <div className="agent-access-popover__meta">
                  <span className="agent-access-popover__primary">
                    {resourceKindLabel(t, grant.resourceKind)} · {grant.resourceId}
                  </span>
                  <span className="agent-access-popover__sub">
                    <span>{accessLevelLabel(t, grant.accessLevel)}</span>
                    <span>{mediaPolicyLabel(t, grant.mediaPolicy)}</span>
                    <span>
                      {formatTtlCountdown(grant.expiresAt, t("agent.ttlNever"), t("agent.ttlExpired"))}
                    </span>
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={revokeGrantMutation.isPending}
                  onClick={() => revokeGrantMutation.mutate(grant.id)}
                >
                  {t("agent.revoke")}
                </Button>
              </div>
            ))
          )}
        </section>

        <section className="agent-access-popover__section">
          <div className="agent-access-popover__section-head">
            <span>{t("agent.auditTitle")}</span>
          </div>
          {auditEntries.length === 0 ? (
            <p className="agent-access-popover__empty">{t("agent.auditEmpty")}</p>
          ) : (
            auditEntries.slice(0, 6).map((entry) => {
              const tokenLabel = tokenNameById.get(entry.tokenId);
              return (
                <div key={entry.id} className="agent-access-popover__row">
                  <div className="agent-access-popover__meta">
                    <span className="agent-access-popover__primary">{entry.action}</span>
                    <span className="agent-access-popover__sub">
                      <span>{transportLabel(t, entry.transport)}</span>
                      {tokenLabel ? <span>{tokenLabel}</span> : null}
                      {entry.resourceKind ? <span>{resourceKindLabel(t, entry.resourceKind)}</span> : null}
                    </span>
                  </div>
                  <Badge
                    variant={
                      entry.decision === "allow"
                        ? "green"
                        : entry.decision === "redacted"
                          ? "amber"
                          : "red"
                    }
                  >
                    {auditDecisionLabel(t, entry.decision)}
                  </Badge>
                </div>
              );
            })
          )}
        </section>

        <div className="agent-access-popover__footer">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setOpen(false);
              onOpenSettings();
            }}
          >
            {t("agent.openSettings")}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={revokeAllMutation.isPending}
            onClick={() => revokeAllMutation.mutate()}
          >
            {t("agent.revokeAll")}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
