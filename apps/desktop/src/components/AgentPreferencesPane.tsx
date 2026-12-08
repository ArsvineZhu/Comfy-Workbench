import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentCapability } from "@comfy-workbench/protocol";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { formatErrorNotice, resolveBackendUrl, workbenchApi } from "@/api/http";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { copyText } from "@/lib/platform";
import "./AgentPreferencesPane.css";

interface AgentPreferencesPaneProps {
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

const ALL_CAPABILITIES: readonly AgentCapability[] = [
  "metaRead",
  "sceneRead",
  "scenePropose",
  "sceneWrite",
  "runRead",
  "runSubmit",
  "assetRead",
  "loraRead",
  "loraWrite",
  "computeRead",
  "computeControl",
];

const DEFAULT_CAPABILITIES: readonly AgentCapability[] = [
  "metaRead",
  "sceneRead",
  "scenePropose",
  "runRead",
];

export function AgentPreferencesPane({ onNotify }: AgentPreferencesPaneProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [selectedCaps, setSelectedCaps] = useState<Set<AgentCapability>>(
    () => new Set(DEFAULT_CAPABILITIES),
  );
  const [mintedSecret, setMintedSecret] = useState<string | null>(null);

  const tokensQuery = useQuery(agentQueries.tokens());
  const auditQuery = useQuery(agentQueries.audit(30));
  const tokens = tokensQuery.data ?? [];
  const auditEntries = auditQuery.data ?? [];

  const notify = (msg: string, tone: "default" | "error" = "default", detail?: string) => {
    onNotify?.(msg, tone, detail);
  };

  const showError = (err: unknown) => {
    const notice = formatErrorNotice(err);
    notify(notice.message, "error", notice.detail);
  };

  const mintMutation = useMutation({
    mutationFn: () =>
      workbenchApi.auth.mintToken({
        name: name.trim(),
        capabilities: Array.from(selectedCaps),
      }),
    onSuccess: (res) => {
      setName("");
      setMintedSecret(res.token);
      void queryClient.invalidateQueries({ queryKey: agentKeys.tokens });
    },
    onError: showError,
  });

  const revokeMutation = useMutation({
    mutationFn: (tokenId: string) => workbenchApi.auth.revokeToken(tokenId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.all });
      notify(t("agent.revokedGrant"));
    },
    onError: showError,
  });

  const toggleCap = (cap: AgentCapability) => {
    setSelectedCaps((prev) => {
      const next = new Set(prev);
      if (next.has(cap)) {
        next.delete(cap);
      } else {
        next.add(cap);
      }
      return next;
    });
  };

  const resolvedMcp = resolveBackendUrl("/mcp");
  const mcpHttpUrl = resolvedMcp.startsWith("http")
    ? resolvedMcp
    : `${typeof window !== "undefined" ? window.location.origin : ""}${resolvedMcp}`;
  const mcpStdioCmd = `workbench mcp --agent-token ${mintedSecret ?? "<agent-token>"}`;

  return (
    <div className="agent-prefs">
      <section className="agent-prefs__card">
        <h3 className="agent-prefs__section-title">{t("agent.prefs.mintTitle")}</h3>
        <div className="agent-prefs__mint-row">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("agent.newTokenPlaceholder")}
            aria-label={t("agent.prefs.tokenName")}
          />
          <Button
            size="sm"
            variant="primary"
            disabled={!name.trim() || selectedCaps.size === 0 || mintMutation.isPending}
            onClick={() => mintMutation.mutate()}
          >
            <KeyRound className="h-3.5 w-3.5" />
            {t("agent.prefs.mintButton")}
          </Button>
        </div>

        <div className="agent-prefs__field">
          <span className="agent-prefs__field-label">{t("agent.prefs.capabilities")}</span>
          <div className="agent-prefs__caps">
            {ALL_CAPABILITIES.map((cap) => {
              const selected = selectedCaps.has(cap);
              return (
                <button
                  key={cap}
                  type="button"
                  className="agent-prefs__cap-chip"
                  data-selected={selected}
                  aria-pressed={selected}
                  onClick={() => toggleCap(cap)}
                >
                  {cap}
                </button>
              );
            })}
          </div>
        </div>

        {mintedSecret ? (
          <div className="agent-prefs__secret-box">
            <span>{t("agent.prefs.copyOnceHint")}</span>
            <div className="agent-prefs__code-row">
              <code className="agent-prefs__code">{mintedSecret}</code>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("common.copy")}
                onClick={() => {
                  void copyText(mintedSecret);
                  notify(t("common.copied"));
                }}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setMintedSecret(null)}>
                {t("agent.prefs.dismissToken")}
              </Button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="agent-prefs__card">
        <h3 className="agent-prefs__section-title">{t("agent.prefs.connectTitle")}</h3>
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
      </section>

      <section className="agent-prefs__card">
        <h3 className="agent-prefs__section-title">{t("agent.prefs.activeTokens")}</h3>
        {tokens.length === 0 ? (
          <p className="agent-prefs__empty">{t("agent.prefs.noTokens")}</p>
        ) : (
          <div className="agent-prefs__list">
            {tokens.map((tok) => (
              <div key={tok.id} className="agent-prefs__row">
                <div className="agent-prefs__row-meta">
                  <span className="agent-prefs__row-title">{tok.name}</span>
                  <span className="agent-prefs__row-sub">
                    <span>{tok.capabilities.join(", ")}</span>
                  </span>
                </div>
                {tok.revokedAt ? (
                  <Badge variant="outline">{t("agent.prefs.revoked")}</Badge>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={revokeMutation.isPending}
                    onClick={() => revokeMutation.mutate(tok.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("agent.revoke")}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="agent-prefs__card">
        <h3 className="agent-prefs__section-title">{t("agent.prefs.auditTitle")}</h3>
        {auditEntries.length === 0 ? (
          <p className="agent-prefs__empty">{t("agent.auditEmpty")}</p>
        ) : (
          <div className="agent-prefs__list">
            {auditEntries.map((entry) => (
              <div key={entry.id} className="agent-prefs__row">
                <div className="agent-prefs__row-meta">
                  <span className="agent-prefs__row-title">{entry.action}</span>
                  <span className="agent-prefs__row-sub">
                    <span>{entry.transport}</span>
                    {entry.resourceKind ? (
                      <span>
                        {entry.resourceKind}:{entry.resourceId ?? "*"}
                      </span>
                    ) : null}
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
                  {entry.decision}
                </Badge>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
