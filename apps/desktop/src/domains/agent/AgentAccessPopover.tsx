import { useMemo, useState } from "react";
import type { ImageLevel, ResourceKind, TokenView } from "@comfy-workbench/protocol";
import { Bot, Check, Edit3, GitPullRequest, KeyRound, Plus, Trash2, X } from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { callOp } from "@/infra/ipc";
import { useOpMutation, useOpQuery } from "@/infra/query";
import {
  Badge,
  Button,
  ErrorCard,
  Popover,
  PopoverContent,
  PopoverTrigger,
  formatTime,
} from "@/ui";
import "@/styles/domains/agent.css";

const EMPTY_TOKENS: readonly TokenView[] = [];

const IMAGE_LEVEL_KEYS: Readonly<Record<ImageLevel, MessageKey>> = {
  none: "agent.media.none",
  metadataOnly: "agent.media.metadataOnly",
  safeImages: "agent.media.safeImagesOnly",
  allImages: "agent.media.includeNsfw",
};

const RESOURCE_KIND_KEYS: Readonly<Record<ResourceKind, MessageKey>> = {
  asset: "agent.resource.asset",
  collection: "agent.resource.collection",
  dictionary: "agent.resource.dictionary",
  loraProject: "agent.resource.loraProject",
  model: "agent.resource.model",
  run: "agent.resource.run",
};

export interface AgentAccessPopoverProps {
  readonly openProposalsCount?: number;
  readonly pendingLoginsCount?: number;
  readonly onOpenProposals: () => void;
  readonly onOpenMintDialog: (editToken?: TokenView | null) => void;
}

export function AgentAccessPopover({
  openProposalsCount = 0,
  pendingLoginsCount = 0,
  onOpenProposals,
  onOpenMintDialog,
}: AgentAccessPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [revokingAll, setRevokingAll] = useState(false);

  const tokensQuery = useOpQuery("token.list", {}, { enabled: open });
  const loginsQuery = useOpQuery("auth.login.pending", {}, { enabled: open });
  const auditQuery = useOpQuery("audit.list", { limit: 15 }, { enabled: open });

  const allTokens = tokensQuery.data ?? EMPTY_TOKENS;
  const activeTokens = useMemo(() => allTokens.filter((tok) => !tok.revokedAt), [allTokens]);
  const pendingLogins = loginsQuery.data ?? [];
  const auditEntries = auditQuery.data ?? [];

  const revokeMut = useOpMutation("token.revoke", { invalidateDomains: ["auth"] });
  const removeResourceMut = useOpMutation("token.resource.remove", {
    invalidateDomains: ["auth"],
  });
  const approveLoginMut = useOpMutation("auth.login.approve", { invalidateDomains: ["auth"] });
  const denyLoginMut = useOpMutation("auth.login.deny", { invalidateDomains: ["auth"] });

  const handleRevokeAll = async () => {
    if (!activeTokens.length) return;
    setRevokingAll(true);
    try {
      await Promise.all(activeTokens.map((tok) => callOp("token.revoke", { id: tok.id })));
      await tokensQuery.refetch();
    } finally {
      setRevokingAll(false);
    }
  };

  const attentionCount = openProposalsCount + (pendingLogins.length || pendingLoginsCount);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="outline" shape="pill" data-testid="agent-access-trigger">
          <Bot className="h-3.5 w-3.5" />
          <span>{t("agent.pillLabel")}</span>
          {attentionCount > 0 ? <Badge variant="amber">{attentionCount}</Badge> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="agent-popover" align="end">
        <div className="agent-popover__header">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--fg-secondary)]" />
            <span className="text-xs font-semibold">{t("agent.title")}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setOpen(false);
                onOpenProposals();
              }}
            >
              <GitPullRequest className="h-3.5 w-3.5" />
              <span>{t("agent.proposalsCount", { count: openProposalsCount })}</span>
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setOpen(false);
                onOpenMintDialog(null);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("agent.prefs.newTokenBtn")}</span>
            </Button>
          </div>
        </div>

        <div className="agent-popover__body text-xs">
          {tokensQuery.error ? <ErrorCard error={tokensQuery.error} /> : null}

          {pendingLogins.length > 0 ? (
            <section className="space-y-1.5">
              <span className="font-semibold text-[var(--geist-amber)]">
                {t("agent.loginRequestsTitle")}
              </span>
              {pendingLogins.map((req) => (
                <div
                  key={req.requestId}
                  data-testid={`pending-login-${req.requestId}`}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--geist-amber)]/40 bg-[var(--geist-amber-soft)] p-2"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium">
                      {req.clientName || t("agent.externalClient")}
                    </p>
                    <p className="tabular-mono text-[11px] text-[var(--fg-secondary)]">
                      {t("agent.loginUserCode", { code: req.userCode })}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t("agent.loginDeny")}
                      disabled={denyLoginMut.isPending}
                      onClick={() => denyLoginMut.mutate({ requestId: req.requestId })}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={approveLoginMut.isPending}
                      onClick={() => approveLoginMut.mutate({ requestId: req.requestId })}
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{t("agent.loginApprove")}</span>
                    </Button>
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          <section className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--fg-secondary)]">
                {t("agent.prefs.activeTokens")} ({activeTokens.length})
              </span>
              {activeTokens.length > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={revokingAll}
                  onClick={() => void handleRevokeAll()}
                >
                  {t("agent.revokeAll")}
                </Button>
              ) : null}
            </div>
            {activeTokens.length === 0 ? (
              <p className="text-[var(--fg-muted)]">{t("agent.prefs.noTokens")}</p>
            ) : (
              <ul className="space-y-1.5">
                {activeTokens.map((tok) => (
                  <li
                    key={tok.id}
                    className="space-y-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="truncate font-medium">{tok.name}</span>
                        <span className="ml-2 text-[11px] text-[var(--fg-muted)]">
                          {t(IMAGE_LEVEL_KEYS[tok.images])}
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`${t("agent.tokenEdit")} ${tok.name}`}
                          onClick={() => {
                            setOpen(false);
                            onOpenMintDialog(tok);
                          }}
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`${t("agent.revoke")} ${tok.name}`}
                          disabled={revokeMut.isPending}
                          onClick={() => revokeMut.mutate({ id: tok.id })}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-[var(--geist-red)]" />
                        </Button>
                      </div>
                    </div>
                    {tok.resources.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {tok.resources.map((res) => (
                          <button
                            key={`${res.kind}:${res.id}`}
                            type="button"
                            onClick={() =>
                              removeResourceMut.mutate({
                                tokenId: tok.id,
                                kind: res.kind,
                                id: res.id,
                              })
                            }
                            title={t("agent.revoke")}
                            aria-label={`${t("agent.revoke")} ${t(RESOURCE_KIND_KEYS[res.kind])}:${res.id}`}
                            className="inline-flex items-center gap-1 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px]"
                          >
                            <span>
                              {t(RESOURCE_KIND_KEYS[res.kind])}:{res.id}
                            </span>
                            <X className="h-2.5 w-2.5" />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-1.5">
            <span className="font-semibold text-[var(--fg-secondary)]">
              {t("agent.auditTitle")}
            </span>
            {auditEntries.length === 0 ? (
              <p className="text-[var(--fg-muted)]">{t("agent.auditEmpty")}</p>
            ) : (
              <ul className="space-y-1 text-[11px]">
                {auditEntries.slice(0, 8).map((entry) => (
                  <li
                    key={entry.id}
                    className="flex items-center justify-between gap-2 rounded bg-[var(--bg-app)] px-2 py-1"
                  >
                    <span className="tabular-mono truncate">{entry.op}</span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Badge
                        variant={
                          entry.decision === "allow"
                            ? "green"
                            : entry.decision === "redacted"
                              ? "amber"
                              : "red"
                        }
                      >
                        {t(`agent.decision.${entry.decision}`)}
                      </Badge>
                      <span className="tabular-mono text-[var(--fg-muted)]">
                        {formatTime(entry.createdAt)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </PopoverContent>
    </Popover>
  );
}
