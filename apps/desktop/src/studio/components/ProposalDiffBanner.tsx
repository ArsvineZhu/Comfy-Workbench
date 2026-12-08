import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentProposal, JsonValue } from "@comfy-workbench/protocol";
import { Check, ChevronDown, ChevronRight, Sparkles, X } from "lucide-react";
import { agentKeys, agentQueries } from "@/api/agentQueries";
import { formatErrorNotice, workbenchApi } from "@/api/http";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { PromptCollection, PromptScene, TagSection, TagToken } from "@/studio/contracts/document";
import { createSection, createToken, tokensFromRaw } from "@/studio/document/model";
import { normalizeTokenKey } from "@/studio/document/raw";
import "./ProposalDiffBanner.css";

interface ProposalDiffBannerProps {
  collection: PromptCollection;
  scene: PromptScene;
  onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

type JsonObject = { [key in string]?: JsonValue };

function asJsonObject(value: JsonValue | undefined): JsonObject | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value;
  }
  return null;
}

function asStringList(value: JsonValue | undefined): string[] {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  return [];
}

function parseTokenList(value: JsonValue | undefined): TagToken[] | null {
  if (typeof value === "string") {
    return tokensFromRaw(value, { kind: "import", source: "agent" });
  }
  if (!Array.isArray(value)) return null;
  const out: TagToken[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      out.push(createToken(item.trim(), { kind: "import", source: "agent" }));
    } else {
      const obj = asJsonObject(item);
      if (obj && typeof obj.raw === "string" && obj.raw.trim()) {
        out.push({
          id: typeof obj.id === "string" && obj.id ? obj.id : crypto.randomUUID(),
          raw: obj.raw,
          enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
          origin: { kind: "import", source: "agent" },
        });
      }
    }
  }
  return out;
}

function parseSections(value: JsonValue | undefined): TagSection[] | null {
  if (!Array.isArray(value)) return null;
  const sections: TagSection[] = [];
  for (const item of value) {
    const obj = asJsonObject(item);
    if (!obj) continue;
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : "Tags";
    const tokens = parseTokenList(obj.tokens) ?? [];
    sections.push({
      id: typeof obj.id === "string" && obj.id ? obj.id : crypto.randomUUID(),
      title,
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
      tokens,
    });
  }
  return sections.length > 0 ? sections : null;
}

function applyScenePatch(target: PromptScene, patch: JsonObject): PromptScene {
  let next: PromptScene = { ...target };

  if (typeof patch.title === "string" && patch.title.trim()) {
    next = { ...next, title: patch.title };
  }

  const replacedSections = parseSections(patch.sections);
  if (replacedSections) {
    next = { ...next, sections: replacedSections };
  }

  if (typeof patch.positive === "string") {
    const tokens = tokensFromRaw(patch.positive, { kind: "import", source: "agent" });
    const first = next.sections[0];
    next = {
      ...next,
      sections: first
        ? [{ ...first, tokens }, ...next.sections.slice(1)]
        : [createSection("Agent", tokens)],
    };
  }

  const removeList = asStringList(patch.removeTokens ?? patch.removeTags);
  if (removeList.length > 0) {
    const removeKeys = new Set(removeList.map((raw) => normalizeTokenKey(raw)).filter(Boolean));
    next = {
      ...next,
      sections: next.sections.map((sec) => ({
        ...sec,
        tokens: sec.tokens.filter((tok) => !removeKeys.has(normalizeTokenKey(tok.raw))),
      })),
    };
  }

  const addList = asStringList(patch.addTokens ?? patch.addTags ?? patch.addPositive);
  if (addList.length > 0) {
    const additions = addList.map((raw) => createToken(raw, { kind: "import", source: "agent" }));
    const targetTitle = typeof patch.sectionTitle === "string" ? patch.sectionTitle.trim() : "";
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

  const replacedNeg = parseTokenList(patch.negative);
  if (replacedNeg) {
    next = { ...next, negative: replacedNeg };
  }

  const addNeg = asStringList(patch.addNegative);
  if (addNeg.length > 0) {
    const additions = addNeg.map((raw) => createToken(raw, { kind: "import", source: "agent" }));
    next = { ...next, negative: [...next.negative, ...additions] };
  }

  return next;
}

export function applyProposalPatch(
  cur: PromptCollection,
  activeSceneId: string,
  proposal: AgentProposal,
): PromptCollection {
  const patch = asJsonObject(proposal.patch);
  if (!patch) {
    return cur;
  }
  const targetSceneId =
    proposal.resourceKind === "scene"
      ? proposal.resourceId
      : typeof patch.sceneId === "string" && patch.sceneId
        ? patch.sceneId
        : activeSceneId;

  const scenePatch = asJsonObject(patch.scene) ?? patch;
  const nextTitle =
    proposal.resourceKind === "collection" && typeof patch.collectionTitle === "string" && patch.collectionTitle.trim()
      ? patch.collectionTitle
      : cur.title;

  return {
    ...cur,
    title: nextTitle,
    scenes: cur.scenes.map((s) => (s.id === targetSceneId ? applyScenePatch(s, scenePatch) : s)),
  };
}

export function ProposalDiffBanner({
  collection,
  scene,
  onChangeCollection,
  onNotify,
}: ProposalDiffBannerProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const proposalsQuery = useQuery(agentQueries.proposals("pending"));
  const matching = (proposalsQuery.data ?? []).filter(
    (p) =>
      (p.resourceKind === "collection" && p.resourceId === collection.id) ||
      (p.resourceKind === "scene" && p.resourceId === scene.id),
  );

  const applyMutation = useMutation({
    mutationFn: async (proposal: AgentProposal) => {
      onChangeCollection((cur) => applyProposalPatch(cur, scene.id, proposal));
      return workbenchApi.auth.applyProposal(proposal.id);
    },
    onSuccess: () => {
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
