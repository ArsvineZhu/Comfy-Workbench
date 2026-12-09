import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentProposal, AgentProposalPatch, ProposalTagSection, StoredCollection } from "@comfy-workbench/protocol";
import { Check, ChevronDown, ChevronRight, Sparkles, X } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { PromptCollection, PromptScene, TagSection } from "@/studio/contracts/document";
import { createSection, createToken } from "@/studio/document/model";
import { normalizeTokenKey } from "@/studio/document/raw";
import "./ProposalDiffBanner.css";

interface ProposalDiffBannerProps {
  collection: PromptCollection;
  scene: PromptScene;
  onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  onApplyServerCollection?: (stored: StoredCollection) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

type SceneProposalPatch = Extract<AgentProposalPatch, { op: "patchScene" }>;

function toSections(sections: readonly ProposalTagSection[]): TagSection[] {
  return sections.map((sec) => ({
    id: crypto.randomUUID(),
    title: sec.title.trim() || "Tags",
    enabled: true,
    tokens: sec.tokens
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw) => createToken(raw, { kind: "import", source: "agent" })),
  }));
}

function applyScenePatch(target: PromptScene, patch: SceneProposalPatch): PromptScene {
  let next: PromptScene = { ...target };

  if (patch.title?.trim()) {
    next = { ...next, title: patch.title };
  }

  if (patch.sections && patch.sections.length > 0) {
    next = { ...next, sections: toSections(patch.sections) };
  }

  if (patch.positive) {
    const tokens = patch.positive
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw) => createToken(raw, { kind: "import", source: "agent" }));
    const first = next.sections[0];
    next = {
      ...next,
      sections: first
        ? [{ ...first, tokens }, ...next.sections.slice(1)]
        : [createSection("Agent", tokens)],
    };
  }

  if (patch.removeTokens && patch.removeTokens.length > 0) {
    const removeKeys = new Set(patch.removeTokens.map((raw) => normalizeTokenKey(raw)).filter(Boolean));
    next = {
      ...next,
      sections: next.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.filter((tok) => !removeKeys.has(normalizeTokenKey(tok.raw))),
      })),
    };
  }

  if (patch.addTokens && patch.addTokens.length > 0) {
    const additions = patch.addTokens
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw) => createToken(raw, { kind: "import", source: "agent" }));
    if (additions.length > 0) {
      const targetTitle = patch.sectionTitle?.trim() ?? "";
      if (targetTitle) {
        const idx = next.sections.findIndex((sec) => sec.title === targetTitle);
        if (idx >= 0) {
          next = {
            ...next,
            sections: next.sections.map((sec, i) =>
              i === idx ? { ...sec, tokens: [...sec.tokens, ...additions] } : sec,
            ),
          };
        } else {
          next = { ...next, sections: [...next.sections, createSection(targetTitle, additions)] };
        }
      } else if (next.sections[0]) {
        const first = next.sections[0];
        next = {
          ...next,
          sections: [{ ...first, tokens: [...first.tokens, ...additions] }, ...next.sections.slice(1)],
        };
      } else {
        next = { ...next, sections: [createSection("Agent", additions)] };
      }
    }
  }

  if (patch.negative) {
    next = {
      ...next,
      negative: patch.negative
        .map((raw) => raw.trim())
        .filter(Boolean)
        .map((raw) => createToken(raw, { kind: "import", source: "agent" })),
    };
  }

  if (patch.addNegative && patch.addNegative.length > 0) {
    const additions = patch.addNegative
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw) => createToken(raw, { kind: "import", source: "agent" }));
    if (additions.length > 0) {
      next = { ...next, negative: [...next.negative, ...additions] };
    }
  }

  return next;
}

export function applyProposalPatch(
  cur: PromptCollection,
  activeSceneId: string,
  proposal: AgentProposal,
): PromptCollection {
  if (proposal.patch.op !== "patchScene") {
    return cur;
  }
  const patch = proposal.patch;
  const targetSceneId =
    proposal.resourceKind === "scene"
      ? proposal.resourceId
      : patch.sceneId || activeSceneId;

  const nextTitle =
    proposal.resourceKind === "collection" && patch.collectionTitle?.trim()
      ? patch.collectionTitle
      : cur.title;

  return {
    ...cur,
    title: nextTitle,
    scenes: cur.scenes.map((s) => (s.id === targetSceneId ? applyScenePatch(s, patch) : s)),
  };
}

export function ProposalDiffBanner({
  collection,
  scene,
  onChangeCollection,
  onApplyServerCollection,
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
    onSuccess: (res, proposal) => {
      if (res.collection && onApplyServerCollection) {
        onApplyServerCollection(res.collection);
      } else {
        onChangeCollection((cur) => res.collection?.collection ?? applyProposalPatch(cur, scene.id, proposal));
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
