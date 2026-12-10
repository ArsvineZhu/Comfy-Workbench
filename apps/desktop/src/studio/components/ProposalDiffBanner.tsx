import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentProposal, StoredCollection } from "@comfy-workbench/protocol";
import { Check, ChevronDown, ChevronRight, Sparkles, X } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { PromptCollection, PromptScene } from "@/studio/contracts/document";
import "./ProposalDiffBanner.css";

interface ProposalDiffBannerProps {
  collection: PromptCollection;
  scene: PromptScene;
  onApplyServerCollection?: (stored: StoredCollection) => void;
  onReloadFromServer?: () => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function ProposalDiffBanner({
  collection,
  scene,
  onApplyServerCollection,
  onReloadFromServer,
  onNotify,
}: ProposalDiffBannerProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const proposalsQuery = useQuery(agentQueries.proposals("pending"));
  const matching = (proposalsQuery.data ?? []).filter(
    (p) =>
      p.patch.op === "patchScene" &&
      ((p.resourceKind === "collection" && p.resourceId === collection.id) ||
        (p.resourceKind === "scene" && p.resourceId === scene.id)),
  );

  const applyMutation = useMutation({
    mutationFn: (proposal: AgentProposal) => workbenchApi.auth.applyProposal(proposal.id),
    onSuccess: (res) => {
      if (res.collection && onApplyServerCollection) {
        onApplyServerCollection(res.collection);
      } else {
        onReloadFromServer?.();
      }
      void queryClient.invalidateQueries({ queryKey: agentKeys.proposals() });
      onNotify(t("agent.proposalApplied"));
    },
    onError: (err) => {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error");
    },
  });

  const discardMutation = useMutation({
    mutationFn: (proposalId: string) => workbenchApi.auth.discardProposal(proposalId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: agentKeys.proposals() });
      onNotify(t("agent.proposalDiscarded"));
    },
    onError: (err) => {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error");
    },
  });

  if (matching.length === 0) {
    return null;
  }

  return (
    <div className="proposal-banner-list">
      {matching.map((proposal) => {
        const expanded = Boolean(expandedIds[proposal.id]);
        return (
          <div key={proposal.id} className="proposal-banner" role="region" aria-label={t("agent.proposalBannerTitle")}>
            <div className="proposal-banner__head">
              <div className="proposal-banner__info">
                <span className="proposal-banner__badge">
                  <Sparkles className="h-3.5 w-3.5" />
                  {t("agent.proposalBannerTitle")}
                </span>
                <span className="proposal-banner__summary" title={proposal.summary}>
                  {proposal.summary}
                </span>
              </div>

              <div className="proposal-banner__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setExpandedIds((prev) => ({ ...prev, [proposal.id]: !prev[proposal.id] }))
                  }
                >
                  {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  {t(expanded ? "agent.proposalHideDiff" : "agent.proposalViewDiff")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={applyMutation.isPending || discardMutation.isPending}
                  onClick={() => applyMutation.mutate(proposal)}
                >
                  <Check className="h-3.5 w-3.5" />
                  {t("agent.proposalApply")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={applyMutation.isPending || discardMutation.isPending}
                  onClick={() => discardMutation.mutate(proposal.id)}
                >
                  <X className="h-3.5 w-3.5" />
                  {t("agent.proposalDiscard")}
                </Button>
              </div>
            </div>

            {expanded ? (
              <pre className="proposal-banner__diff">{JSON.stringify(proposal.patch, null, 2)}</pre>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
