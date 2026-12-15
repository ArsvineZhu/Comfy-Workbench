import { useMemo, useState } from "react";
import type { ProposalStatus, ProposalView, ResourceKind } from "@comfy-workbench/protocol";
import { AlertTriangle, Check, GitPullRequest, RotateCcw, X } from "lucide-react";
import { useI18n, type MessageKey } from "@/infra/i18n";
import { isWorkbenchError } from "@/infra/ipc";
import { useOpMutation, useOpQuery } from "@/infra/query";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  ErrorCard,
  SegmentedControl,
  formatTime,
} from "@/ui";
import "@/styles/domains/agent.css";

const EMPTY_PROPOSALS: readonly ProposalView[] = [];

const RESOURCE_KIND_KEYS: Readonly<Record<ResourceKind, MessageKey>> = {
  asset: "agent.resource.asset",
  collection: "agent.resource.collection",
  dictionary: "agent.resource.dictionary",
  loraProject: "agent.resource.loraProject",
  model: "agent.resource.model",
  run: "agent.resource.run",
};

export interface AgentProposalsDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function AgentProposalsDrawer({ open, onOpenChange }: AgentProposalsDrawerProps) {
  const { t } = useI18n();
  const [statusFilter, setStatusFilter] = useState<ProposalStatus>("open");
  const [selectedId, setSelectedId] = useState<string>("");
  const [conflictAlert, setConflictAlert] = useState(false);

  const listQuery = useOpQuery(
    "proposal.list",
    { status: statusFilter, limit: 50 },
    { enabled: open },
  );
  const proposals = listQuery.data ?? EMPTY_PROPOSALS;

  const activeId = useMemo(
    () =>
      selectedId && proposals.some((p) => p.id === selectedId)
        ? selectedId
        : (proposals[0]?.id ?? ""),
    [proposals, selectedId],
  );

  const viewQuery = useOpQuery(
    "proposal.view",
    { id: activeId },
    { enabled: Boolean(open && activeId) },
  );
  const diffQuery = useOpQuery(
    "proposal.diff",
    { id: activeId },
    { enabled: Boolean(open && activeId) },
  );
  const selected = viewQuery.data ?? proposals.find((p) => p.id === activeId) ?? null;
  const diff = diffQuery.data;

  const mergeMut = useOpMutation("proposal.merge", {
    invalidateDomains: ["proposals", "studio", "lora", "assets"],
    onSuccess: () => setConflictAlert(false),
    onError: (err) => {
      if (isWorkbenchError(err) && err.api.code === "CONFLICT") {
        setConflictAlert(true);
        void viewQuery.refetch();
        void diffQuery.refetch();
      }
    },
  });
  const closeMut = useOpMutation("proposal.close", { invalidateDomains: ["proposals"] });
  const revertMut = useOpMutation("proposal.revert", {
    invalidateDomains: ["proposals", "studio", "lora", "assets"],
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="agent-proposals-dialog">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-3 pr-10">
          <div className="flex items-center gap-2">
            <GitPullRequest className="h-4 w-4 text-[var(--fg-secondary)]" />
            <DialogTitle>{t("agent.proposalsDrawerTitle")}</DialogTitle>
          </div>
          <SegmentedControl
            size="sm"
            kind="selection"
            aria-label={t("agent.proposalsDrawerTitle")}
            value={statusFilter}
            onValueChange={(next) => {
              setConflictAlert(false);
              setStatusFilter(next);
            }}
            options={[
              { value: "open", label: t("agent.proposalStatus.open") },
              { value: "merged", label: t("agent.proposalStatus.merged") },
              { value: "closed", label: t("agent.proposalStatus.closed") },
            ]}
          />
        </div>

        <div className="agent-proposals-grid">
          <aside className="overflow-y-auto border-r border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-2">
            {proposals.length === 0 ? (
              <p className="p-4 text-center text-xs text-[var(--fg-muted)]">
                {t("agent.proposalsEmpty")}
              </p>
            ) : (
              <div className="space-y-1">
                {proposals.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setConflictAlert(false);
                      setSelectedId(p.id);
                    }}
                    className={`w-full rounded-lg p-2 text-left text-xs transition-colors ${
                      p.id === activeId
                        ? "bg-[var(--sidebar-active)] text-[var(--fg-primary)]"
                        : "hover:bg-[var(--bg-elevated)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="tabular-mono font-semibold">#{p.number}</span>
                      <Badge
                        variant={
                          p.status === "merged" ? "green" : p.status === "open" ? "blue" : "outline"
                        }
                      >
                        {t(`agent.proposalStatus.${p.status}`)}
                      </Badge>
                    </div>
                    <p className="mt-1 truncate font-medium">{p.title || p.op}</p>
                    <p className="truncate text-[11px] text-[var(--fg-muted)]">
                      {p.tokenName || p.tokenId} · {t(RESOURCE_KIND_KEYS[p.resource.kind])}
                    </p>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <div className="flex flex-col overflow-y-auto p-4 text-xs">
            {listQuery.error ? <ErrorCard error={listQuery.error} className="mb-3" /> : null}
            {mergeMut.error && mergeMut.error.api.code !== "CONFLICT" ? (
              <ErrorCard error={mergeMut.error} className="mb-3" />
            ) : null}
            {conflictAlert || diff?.hasConflict ? (
              <div
                role="alert"
                data-testid="proposal-conflict-banner"
                className="mb-3 flex items-center gap-2 rounded-lg border border-[var(--geist-amber)]/40 bg-[var(--geist-amber-soft)] px-3 py-2 text-xs"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--geist-amber)]" />
                <span>{t("agent.proposalConflictNotice")}</span>
              </div>
            ) : null}

            {!selected ? (
              <p className="py-12 text-center text-[var(--fg-muted)]">
                {t("agent.proposalsEmpty")}
              </p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
                  <div>
                    <h4 className="text-sm font-semibold">
                      #{selected.number} {selected.title || selected.op}
                    </h4>
                    <p className="mt-0.5 text-[11px] text-[var(--fg-muted)]">
                      {selected.op} · {t(RESOURCE_KIND_KEYS[selected.resource.kind])}:
                      {selected.resource.id} · {formatTime(selected.createdAt)}
                    </p>
                    {selected.summary ? (
                      <p className="mt-1 text-[var(--fg-secondary)]">{selected.summary}</p>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {selected.status === "open" ? (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={closeMut.isPending}
                          onClick={() => closeMut.mutate({ id: selected.id })}
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>{t("agent.proposalClose")}</span>
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={mergeMut.isPending}
                          onClick={() => mergeMut.mutate({ id: selected.id })}
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>{t("agent.proposalMerge")}</span>
                        </Button>
                      </>
                    ) : selected.status === "merged" && selected.canRevert ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={revertMut.isPending}
                        onClick={() => revertMut.mutate({ id: selected.id })}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>{t("agent.proposalRevert")}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                {diff && diff.entries.length > 0 ? (
                  <div className="space-y-2" data-testid="proposal-diff-entries">
                    {diff.entries.map((entry) => (
                      <div key={entry.field} className="space-y-1">
                        <span className="tabular-mono text-[11px] font-semibold text-[var(--fg-secondary)]">
                          {entry.field}
                        </span>
                        <div className="agent-diff-row">
                          <pre className="overflow-x-auto whitespace-pre-wrap text-[var(--geist-red)]">
                            - {entry.before || t("agent.diffEmpty")}
                          </pre>
                          <pre className="overflow-x-auto whitespace-pre-wrap text-[var(--geist-green)]">
                            + {entry.after || t("agent.diffEmpty")}
                          </pre>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <pre className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-[11px]">
                    {selected.inputJson}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
