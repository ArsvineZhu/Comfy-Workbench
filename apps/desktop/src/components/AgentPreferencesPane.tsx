import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, History, KeyRound, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { formatErrorNotice, resolveBackendUrl, workbenchApi } from "@/api/http";
import { AgentMintTokenDialog } from "@/components/AgentMintTokenDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n";
import {
  auditDecisionLabel,
  capabilityLabel,
  formatShortTimestamp,
  resourceKindLabel,
  transportLabel,
} from "@/lib/agentLabels";
import { copyText } from "@/lib/platform";
import "./AgentPreferencesPane.css";

interface AgentPreferencesPaneProps {
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

type AgentPrefsTab = "active" | "audit" | "history";

const ALL_TOKENS_FILTER = "__all__";
const VISIBLE_CAPS_LIMIT = 4;

export function AgentPreferencesPane({ onNotify }: AgentPreferencesPaneProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<AgentPrefsTab>("active");
  const [mintOpen, setMintOpen] = useState(false);
  const [auditTokenFilter, setAuditTokenFilter] = useState<string>(ALL_TOKENS_FILTER);
  const [confirmClearAudit, setConfirmClearAudit] = useState(false);
  const [confirmPurgeHistory, setConfirmPurgeHistory] = useState(false);

  const tokensQuery = useQuery(agentQueries.tokens());
  const auditQuery = useQuery(agentQueries.audit(50));
  const tokens = useMemo(() => tokensQuery.data ?? [], [tokensQuery.data]);
  const activeTokens = useMemo(() => tokens.filter((tok) => !tok.revokedAt), [tokens]);
  const revokedTokens = useMemo(() => tokens.filter((tok) => Boolean(tok.revokedAt)), [tokens]);
  const tokenNameById = useMemo(() => new Map(tokens.map((tok) => [tok.id, tok.name])), [tokens]);

  const auditEntries = useMemo(() => {
    const raw = auditQuery.data ?? [];
    if (auditTokenFilter === ALL_TOKENS_FILTER) {
      return raw;
    }
    return raw.filter((entry) => entry.tokenId === auditTokenFilter);
  }, [auditQuery.data, auditTokenFilter]);

  const notify = (msg: string, tone: "default" | "error" = "default", detail?: string) => {
    onNotify?.(msg, tone, detail);
  };

  const showError = (err: unknown) => {
    const notice = formatErrorNotice(err);
    notify(notice.message, "error", notice.detail);
  };

  const revokeMutation = useMutation({
    mutationFn: (tokenId: string) => workbenchApi.auth.revokeToken(tokenId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
      notify(t("agent.revokedGrant"));
    },
    onError: showError,
  });

  const purgeHistoryMutation = useMutation({
    mutationFn: () => workbenchApi.auth.purgeRevokedTokens(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.tokens });
      notify(t("agent.prefs.purgedHistoryToast", { count: res.deleted }));
    },
    onError: showError,
  });

  const clearAuditMutation = useMutation({
    mutationFn: () => workbenchApi.auth.clearAudit(),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.auditPrefix });
      notify(t("agent.prefs.clearedAuditToast", { count: res.deleted }));
    },
    onError: showError,
  });

  const resolvedMcp = resolveBackendUrl("/mcp");
  const mcpHttpUrl = resolvedMcp.startsWith("http")
    ? resolvedMcp
    : `${typeof window !== "undefined" ? window.location.origin : ""}${resolvedMcp}`;
  const mcpStdioCmd = "workbench mcp --agent-token <agent-token>";

  const tabOptions: SegmentedOption<AgentPrefsTab>[] = [
    {
      value: "active",
      label: `${t("agent.prefs.tab.active")}${activeTokens.length > 0 ? ` (${activeTokens.length})` : ""}`,
      icon: <KeyRound className="h-3.5 w-3.5" />,
    },
    {
      value: "audit",
      label: t("agent.prefs.tab.audit"),
      icon: <ShieldCheck className="h-3.5 w-3.5" />,
    },
    {
      value: "history",
      label: `${t("agent.prefs.tab.history")}${revokedTokens.length > 0 ? ` (${revokedTokens.length})` : ""}`,
      icon: <History className="h-3.5 w-3.5" />,
    },
  ];

  return (
    <div className="agent-prefs">
      <div className="agent-prefs__top">
        <SegmentedControl
          size="sm"
          kind="tabs"
          value={tab}
          onValueChange={setTab}
          options={tabOptions}
          aria-label={t("prefs.section.agent")}
        />
        {tab === "active" ? (
          <Button size="sm" variant="primary" onClick={() => setMintOpen(true)}>
            <Plus className="h-3.5 w-3.5" />
            {t("agent.prefs.newTokenBtn")}
          </Button>
        ) : null}
      </div>

      {tab === "active" ? (
        <div className="agent-prefs__pane">
          <p className="agent-prefs__summary">{t("agent.prefs.activeSummary")}</p>

          <section className="agent-prefs__card">
            {activeTokens.length === 0 ? (
              <p className="agent-prefs__empty">{t("agent.prefs.noTokens")}</p>
            ) : (
              <div className="agent-prefs__list">
                {activeTokens.map((tok) => {
                  const shown = tok.capabilities.slice(0, VISIBLE_CAPS_LIMIT);
                  const hiddenCount = tok.capabilities.length - shown.length;
                  return (
                    <div key={tok.id} className="agent-prefs__row">
                      <div className="agent-prefs__row-meta">
                        <div className="agent-prefs__row-head">
                          <span className="agent-prefs__row-title">{tok.name}</span>
                          <span className="agent-prefs__row-time">
                            {t("agent.prefs.createdAt", { time: formatShortTimestamp(tok.createdAt) })}
                          </span>
                        </div>
                        <div className="agent-prefs__caps-pills">
                          {shown.map((cap) => (
                            <Badge key={cap} variant="outline">
                              {capabilityLabel(t, cap)}
                            </Badge>
                          ))}
                          {hiddenCount > 0 ? (
                            <Badge variant="default">{t("agent.prefs.moreCaps", { count: hiddenCount })}</Badge>
                          ) : null}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={revokeMutation.isPending}
                        onClick={() => revokeMutation.mutate(tok.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {t("agent.revoke")}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <Disclosure defaultOpen={false} title={t("agent.prefs.connectTitle")} className="agent-prefs__connect">
            <div className="agent-prefs__connect-body">
              <div className="agent-prefs__field">
                <span className="agent-prefs__field-label">{t("agent.prefs.stdioCmd")}</span>
                <div className="agent-prefs__code-row">
                  <code className="agent-prefs__code">{mcpStdioCmd}</code>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("common.copy")}
                    onClick={() => {
                      void copyText(mcpStdioCmd);
                      notify(t("common.copied"));
                    }}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <div className="agent-prefs__field">
                <span className="agent-prefs__field-label">{t("agent.prefs.httpUrl")}</span>
                <div className="agent-prefs__code-row">
                  <code className="agent-prefs__code">{mcpHttpUrl}</code>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("common.copy")}
                    onClick={() => {
                      void copyText(mcpHttpUrl);
                      notify(t("common.copied"));
                    }}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </div>
          </Disclosure>
        </div>
      ) : null}

      {tab === "audit" ? (
        <section className="agent-prefs__card">
          <div className="agent-prefs__toolbar">
            <div className="w-44">
              <Select value={auditTokenFilter} onValueChange={setAuditTokenFilter}>
                <SelectTrigger className="h-7 text-[11px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_TOKENS_FILTER}>{t("agent.prefs.filterAllTokens")}</SelectItem>
                  {tokens.map((tok) => (
                    <SelectItem key={tok.id} value={tok.id}>
                      {tok.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="agent-prefs__toolbar-actions">
              <Button
                size="sm"
                variant="ghost"
                disabled={auditQuery.isFetching}
                onClick={() => void auditQuery.refetch()}
              >
                <RefreshCw className={`h-3 w-3 ${auditQuery.isFetching ? "animate-spin" : ""}`} />
                {t("common.refresh")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={(auditQuery.data?.length ?? 0) === 0 || clearAuditMutation.isPending}
                onClick={() => setConfirmClearAudit(true)}
              >
                {t("agent.prefs.clearAudit")}
              </Button>
            </div>
          </div>

          {auditEntries.length === 0 ? (
            <p className="agent-prefs__empty">{t("agent.auditEmpty")}</p>
          ) : (
            <div className="agent-prefs__list">
              {auditEntries.map((entry) => {
                const tokName = tokenNameById.get(entry.tokenId) ?? entry.tokenId;
                return (
                  <div key={entry.id} className="agent-prefs__row">
                    <div className="agent-prefs__row-meta">
                      <div className="agent-prefs__row-head">
                        <span className="agent-prefs__row-title">{entry.action}</span>
                        <span className="agent-prefs__row-time">{formatShortTimestamp(entry.createdAt)}</span>
                      </div>
                      <div className="agent-prefs__row-sub">
                        <Badge variant="outline">{transportLabel(t, entry.transport)}</Badge>
                        <span>{tokName}</span>
                        {entry.resourceKind ? (
                          <span>
                            {resourceKindLabel(t, entry.resourceKind)}
                            {entry.resourceId ? ` · ${entry.resourceId}` : ""}
                          </span>
                        ) : null}
                      </div>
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
              })}
            </div>
          )}
        </section>
      ) : null}

      {tab === "history" ? (
        <section className="agent-prefs__card">
          <div className="agent-prefs__toolbar">
            <span className="agent-prefs__section-title">
              {t("agent.prefs.tab.history")} ({revokedTokens.length})
            </span>
            <Button
              size="sm"
              variant="destructive"
              disabled={revokedTokens.length === 0 || purgeHistoryMutation.isPending}
              onClick={() => setConfirmPurgeHistory(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t("agent.prefs.purgeHistory")}
            </Button>
          </div>

          {revokedTokens.length === 0 ? (
            <p className="agent-prefs__empty">{t("agent.prefs.noHistoryTokens")}</p>
          ) : (
            <div className="agent-prefs__list">
              {revokedTokens.map((tok) => (
                <div key={tok.id} className="agent-prefs__row">
                  <div className="agent-prefs__row-meta">
                    <div className="agent-prefs__row-head">
                      <span className="agent-prefs__row-title">{tok.name}</span>
                      {tok.revokedAt ? (
                        <span className="agent-prefs__row-time">
                          {t("agent.prefs.revokedAt", { time: formatShortTimestamp(tok.revokedAt) })}
                        </span>
                      ) : null}
                    </div>
                    <div className="agent-prefs__caps-pills">
                      {tok.capabilities.slice(0, VISIBLE_CAPS_LIMIT).map((cap) => (
                        <Badge key={cap} variant="outline">
                          {capabilityLabel(t, cap)}
                        </Badge>
                      ))}
                      {tok.capabilities.length > VISIBLE_CAPS_LIMIT ? (
                        <Badge variant="default">
                          {t("agent.prefs.moreCaps", { count: tok.capabilities.length - VISIBLE_CAPS_LIMIT })}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <Badge variant="outline">{t("agent.prefs.revoked")}</Badge>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      <AgentMintTokenDialog open={mintOpen} onOpenChange={setMintOpen} onNotify={notify} />

      <ConfirmDialog
        open={confirmClearAudit}
        onOpenChange={setConfirmClearAudit}
        title={t("agent.prefs.clearAuditConfirmTitle")}
        description={t("agent.prefs.clearAuditConfirmDesc")}
        onConfirm={() => clearAuditMutation.mutate()}
      />

      <ConfirmDialog
        open={confirmPurgeHistory}
        onOpenChange={setConfirmPurgeHistory}
        title={t("agent.prefs.purgeHistoryConfirmTitle")}
        description={t("agent.prefs.purgeHistoryConfirmDesc", { count: revokedTokens.length })}
        onConfirm={() => purgeHistoryMutation.mutate()}
      />
    </div>
  );
}
