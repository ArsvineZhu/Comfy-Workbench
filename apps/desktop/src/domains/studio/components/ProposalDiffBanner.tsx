import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Sparkles, X } from "lucide-react";
import type {
  PromptCollection,
  ProposalDiff,
  ProposalView,
  StoredCollection,
} from "@comfy-workbench/protocol";
import { callOp, subscribeEvents } from "../../../infra/ipc";
import { Badge, Button } from "../../../ui";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";

export interface ProposalDiffBannerProps {
  readonly collection: PromptCollection;
  readonly onApplyServerCollection: (stored: StoredCollection) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

async function fetchOpenCollectionProposals(
  collectionId: string,
): Promise<readonly ProposalView[]> {
  const list = await callOp("proposal.list", { status: "open", limit: 50 });
  if (!Array.isArray(list)) return [];
  return list.filter(
    (p) =>
      p.status === "open" && p.resource.kind === "collection" && p.resource.id === collectionId,
  );
}

export function ProposalDiffBanner({
  collection,
  onApplyServerCollection,
  onNotify,
}: ProposalDiffBannerProps): React.JSX.Element | null {
  const { t } = useStudioText();
  const [proposals, setProposals] = useState<readonly ProposalView[]>([]);
  const [diffsById, setDiffsById] = useState<Readonly<Record<string, ProposalDiff>>>({});
  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadOpenProposals = useCallback(async () => {
    try {
      setProposals(await fetchOpenCollectionProposals(collection.id));
    } catch {
      // Non-fatal if caller cannot list proposals.
    }
  }, [collection.id]);

  useEffect(() => {
    let cancelled = false;
    void fetchOpenCollectionProposals(collection.id)
      .then((items) => {
        if (!cancelled) setProposals(items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [collection.id]);

  useEffect(() => {
    return subscribeEvents((ev) => {
      if (ev.event.kind === "proposalUpdated") {
        const p = ev.event.proposal;
        if (p.resource.kind === "collection" && p.resource.id === collection.id) {
          void loadOpenProposals();
        }
      }
    });
  }, [collection.id, loadOpenProposals]);

  const handleToggleDiff = async (proposalId: string) => {
    const nextOpen = !expandedIds[proposalId];
    setExpandedIds((prev) => ({ ...prev, [proposalId]: nextOpen }));
    if (nextOpen && !diffsById[proposalId]) {
      try {
        const diff = await callOp("proposal.diff", { id: proposalId });
        if (diff && Array.isArray(diff.entries)) {
          setDiffsById((prev) => ({ ...prev, [proposalId]: diff }));
        }
      } catch (err) {
        onNotify(formatWorkbenchErrorMessage(err), "error");
      }
    }
  };

  const handleMerge = async (proposal: ProposalView) => {
    setBusyId(proposal.id);
    try {
      await callOp("proposal.merge", { id: proposal.id });
      const refreshed = await callOp("collections.get", { id: collection.id });
      if (refreshed?.collection) {
        onApplyServerCollection(refreshed);
      }
      await loadOpenProposals();
      onNotify(t("agent.proposalApplied"));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleClose = async (proposal: ProposalView) => {
    setBusyId(proposal.id);
    try {
      await callOp("proposal.close", { id: proposal.id });
      await loadOpenProposals();
      onNotify(t("agent.proposalDiscarded"));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  if (proposals.length === 0) return null;

  return (
    <div className="studio-proposal-stack">
      {proposals.map((proposal) => {
        const expanded = Boolean(expandedIds[proposal.id]);
        const diff = diffsById[proposal.id];
        const isBusy = busyId === proposal.id;

        return (
          <div
            key={proposal.id}
            role="region"
            aria-label={t("agent.proposalBannerTitle")}
            className="studio-proposal-card"
          >
            <div className="studio-proposal-card__head">
              <div className="studio-proposal-card__info">
                <Badge variant="blue" className="studio-proposal-card__badge">
                  <Sparkles className="h-3 w-3" />
                  <span>
                    {t("agent.proposalBannerTitle")} #{proposal.number}
                  </span>
                </Badge>
                {proposal.tokenName ? (
                  <span className="studio-proposal-card__caller">{proposal.tokenName}</span>
                ) : null}
                <span className="studio-proposal-card__summary" title={proposal.summary}>
                  {proposal.title || proposal.summary}
                </span>
              </div>
              <div className="studio-proposal-card__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void handleToggleDiff(proposal.id)}
                >
                  {expanded ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {expanded ? t("agent.proposalHideDiff") : t("agent.proposalViewDiff")}
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={isBusy}
                  onClick={() => void handleMerge(proposal)}
                >
                  <Check className="h-3.5 w-3.5" />
                  <span>{t("agent.proposalApply")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={isBusy}
                  onClick={() => void handleClose(proposal)}
                >
                  <X className="h-3.5 w-3.5" />
                  <span>{t("agent.proposalDiscard")}</span>
                </Button>
              </div>
            </div>
            {expanded ? (
              <div className="studio-proposal-card__diff">
                {diff?.hasConflict ? (
                  <div className="studio-proposal-card__conflict">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      {t("studio.proposalRevisionChanged", {
                        base: diff.baseRevision.slice(0, 10),
                        current: diff.currentRevision.slice(0, 10),
                      })}
                    </span>
                  </div>
                ) : null}
                {diff && diff.entries.length > 0 ? (
                  <div className="studio-proposal-diff-list">
                    {diff.entries.map((entry, idx) => (
                      <div key={`${entry.field}:${idx}`} className="studio-proposal-diff-row">
                        <div className="studio-proposal-diff-row__field">{entry.field}</div>
                        {entry.before ? (
                          <div className="studio-proposal-diff-row__before">− {entry.before}</div>
                        ) : null}
                        {entry.after ? (
                          <div className="studio-proposal-diff-row__after">+ {entry.after}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <pre className="studio-proposal-card__raw">{proposal.inputJson}</pre>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
