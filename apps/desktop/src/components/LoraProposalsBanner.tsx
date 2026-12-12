import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentProposal, LoraProjectItemDto } from "@comfy-workbench/protocol";
import { Check, ChevronDown, ChevronRight, Sparkles, X } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { hubKeys } from "@/api/hubQueries";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import "./LoraProposalsBanner.css";

interface LoraProposalsBannerProps {
  projectName: string;
  items: LoraProjectItemDto[];
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function LoraProposalsBanner({ projectName, items, onNotify }: LoraProposalsBannerProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);

  const proposalsQuery = useQuery(agentQueries.proposals("pending"));
  const matching = (proposalsQuery.data ?? []).filter(
    (p) =>
      p.resourceKind === "loraProject" &&
      p.resourceId === projectName &&
      p.patch.op === "setCaptionOverride",
  );

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: agentKeys.proposals() });
    void queryClient.invalidateQueries({ queryKey: hubKeys.loraProjectPrefix });
  };

  const applyOneMutation = useMutation({
    mutationFn: (proposal: AgentProposal) => workbenchApi.auth.applyProposal(proposal.id),
    onSuccess: () => {
      invalidateAll();
      onNotify(t("agent.proposalApplied"));
    },
    onError: (err) => onNotify(formatErrorNotice(err).message, "error"),
  });

  const discardOneMutation = useMutation({
    mutationFn: (proposalId: string) => workbenchApi.auth.discardProposal(proposalId),
    onSuccess: () => {
      invalidateAll();
      onNotify(t("agent.proposalDiscarded"));
    },
    onError: (err) => onNotify(formatErrorNotice(err).message, "error"),
  });

  const applyAllMutation = useMutation({
    mutationFn: (proposalIds: string[]) => workbenchApi.auth.applyProposalsBatch({ proposalIds }),
    onSuccess: (res) => {
      invalidateAll();
      onNotify(t("agent.loraProposalsAppliedBatch", { count: res.resolvedCount }));
    },
    onError: (err) => onNotify(formatErrorNotice(err).message, "error"),
  });

  const discardAllMutation = useMutation({
    mutationFn: (proposalIds: string[]) => workbenchApi.auth.discardProposalsBatch({ proposalIds }),
    onSuccess: (res) => {
      invalidateAll();
      onNotify(t("agent.loraProposalsDiscardedBatch", { count: res.resolvedCount }));
    },
    onError: (err) => onNotify(formatErrorNotice(err).message, "error"),
  });

  if (matching.length === 0) {
    return null;
  }

  const itemBySha = new Map(items.map((item) => [item.sha256, item]));
  const allIds = matching.map((p) => p.id);
  const busy =
    applyOneMutation.isPending ||
    discardOneMutation.isPending ||
    applyAllMutation.isPending ||
    discardAllMutation.isPending;

  return (
    <div className="lora-proposals" role="region" aria-label={t("agent.proposalBannerTitle")}>
      <div className="lora-proposals__head">
        <div className="lora-proposals__title">
          <span className="lora-proposals__badge">
            <Sparkles className="h-3.5 w-3.5" />
            {t("agent.proposalBannerTitle")}
          </span>
          <span>{t("agent.loraProposalsTitle", { count: matching.length })}</span>
        </div>

        <div className="lora-proposals__actions">
          <Button size="sm" variant="ghost" onClick={() => setExpanded((prev) => !prev)}>
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {t(expanded ? "agent.proposalHideDiff" : "agent.proposalViewDiff")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => applyAllMutation.mutate(allIds)}
          >
            <Check className="h-3.5 w-3.5" />
            {t("agent.loraProposalsApplyAll", { count: matching.length })}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => discardAllMutation.mutate(allIds)}
          >
            <X className="h-3.5 w-3.5" />
            {t("agent.loraProposalsDiscardAll")}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="lora-proposals__list">
          {matching.map((proposal) => {
            if (proposal.patch.op !== "setCaptionOverride") return null;
            const item = itemBySha.get(proposal.patch.sha256);
            const thumb = item?.thumbUrl ?? item?.mediaUrl ?? null;
            return (
              <div key={proposal.id} className="lora-proposals__item">
                {thumb ? (
                  <img className="lora-proposals__thumb" src={thumb} alt="" loading="lazy" />
                ) : (
                  <div className="lora-proposals__thumb" />
                )}
                <div className="lora-proposals__body">
                  <div className="lora-proposals__meta">
                    <span className="lora-proposals__sha">{proposal.patch.sha256.slice(0, 12)}</span>
                    <span>{proposal.summary}</span>
                  </div>
                  <div className="lora-proposals__diff">
                    {item ? (
                      <div className="lora-proposals__line">
                        <span className="lora-proposals__tag-old">{t("agent.loraProposalsOldCaption")}</span>
                        <span>{item.effectiveCaption}</span>
                      </div>
                    ) : null}
                    <div className="lora-proposals__line">
                      <span className="lora-proposals__tag-new">{t("agent.loraProposalsNewCaption")}</span>
                      <span>{proposal.patch.captionOverride}</span>
                    </div>
                  </div>
                </div>
                <div className="lora-proposals__item-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => applyOneMutation.mutate(proposal)}
                  >
                    <Check className="h-3.5 w-3.5" />
                    {t("agent.proposalApply")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => discardOneMutation.mutate(proposal.id)}
                  >
                    <X className="h-3.5 w-3.5" />
                    {t("agent.proposalDiscard")}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
