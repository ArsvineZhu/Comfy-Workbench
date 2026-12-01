import { stringify } from "yaml";
import { compileGroup } from "../document/compile";
import { isModelTriggerGroup } from "../document/groupCatalog";
import { blockDisplayLabel, effectiveContent, polarities } from "../document/model";
import type { Polarity, PromptDocument, PromptGroup } from "../document/types";
import {
  REDACTED_TOKEN,
  isContainerRedacted,
  isItemRedacted,
  redactDocumentClone,
  type AxAccessMode,
  type CompiledRedactionMatcher,
} from "./redactionPolicy";

interface AgentItemSummary {
  id: string;
  runId: string;
  raw: string;
  enabled: boolean;
  locked: boolean;
  redacted: boolean;
  approxTokens: number;
}

export interface AgentGroupSummary {
  id: string;
  blockId: string;
  blockLabel: string;
  title: string;
  note?: string;
  enabled: boolean;
  locked: boolean;
  redacted: boolean;
  redactedItemCount: number;
  positive: string;
  negative: string;
  tokenCount: number;
  approxPositiveTokens: number;
  approxNegativeTokens: number;
  items: {
    positive: AgentItemSummary[];
    negative: AgentItemSummary[];
  };
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/[\s,;:()[\]{}]+/).filter(Boolean).length;
}

function normalizeProjectionMatcher(
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): CompiledRedactionMatcher {
  return accessMode === "full-access" ? matcher.toFullAccess() : matcher;
}

function summarizeGroupItems(
  group: PromptGroup,
  blockRedacted: boolean,
  matcher: CompiledRedactionMatcher,
): {
  redacted: boolean;
  redactedItemCount: number;
  items: { positive: AgentItemSummary[]; negative: AgentItemSummary[] };
} {
  const triggerGroup = isModelTriggerGroup(group);
  const effectiveBlockRedacted = Boolean(matcher.respectExplicitFlags && blockRedacted);
  let redactedItemCount = 0;
  let anyRedacted = isContainerRedacted(effectiveBlockRedacted, group.redacted, triggerGroup, matcher);

  const mapSide = (side: Polarity): AgentItemSummary[] => {
    const list: AgentItemSummary[] = [];
    for (const run of group.lanes[side].runs) {
      const parentGroupRedacted = Boolean(effectiveBlockRedacted || (matcher.respectExplicitFlags && group.redacted));
      const runRedacted = isContainerRedacted(parentGroupRedacted, run.redacted, triggerGroup, matcher, run.origin);
      if (run.kind === "opaque") {
        const masked = runRedacted ? (run.raw.trim() ? REDACTED_TOKEN : "") : matcher.redactOpaque(run.raw);
        const itemIsRedacted = runRedacted || masked !== run.raw;
        if (itemIsRedacted || runRedacted) anyRedacted = true;
        if (itemIsRedacted && run.raw.trim()) redactedItemCount += 1;
        if (run.raw.length || runRedacted) {
          list.push({
            id: run.id,
            runId: run.id,
            raw: masked,
            enabled: run.enabled,
            locked: run.locked,
            redacted: Boolean((matcher.respectExplicitFlags && run.redacted) || itemIsRedacted),
            approxTokens: estimateTokens(run.raw),
          });
        }
        continue;
      }
      for (const item of run.items) {
        const itemRedacted = isItemRedacted(item, runRedacted, triggerGroup, matcher);
        if (itemRedacted) {
          anyRedacted = true;
          redactedItemCount += 1;
        }
        list.push({
          id: item.id,
          runId: run.id,
          raw: itemRedacted ? REDACTED_TOKEN : item.raw,
          enabled: item.enabled,
          locked: item.locked,
          redacted: itemRedacted,
          approxTokens: estimateTokens(item.raw),
        });
      }
    }
    return list;
  };

  const positive = mapSide("positive");
  const negative = mapSide("negative");

  return {
    redacted: anyRedacted,
    redactedItemCount,
    items: { positive, negative },
  };
}

export function projectGroupsForAgent(
  document: PromptDocument,
  redactedDocument: PromptDocument,
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): AgentGroupSummary[] {
  const activeMatcher = normalizeProjectionMatcher(accessMode, matcher);
  const groups: AgentGroupSummary[] = [];

  for (const [blockIndex, block] of document.blocks.entries()) {
    const blockLabel = blockDisplayLabel(block);
    const redactedBlock = redactedDocument.blocks[blockIndex] ?? block;
    const origGroups = effectiveContent(block).groups;
    const redGroups = effectiveContent(redactedBlock).groups;

    for (const [groupIndex, group] of origGroups.entries()) {
      const redGroup = redGroups[groupIndex] ?? group;
      const trueCompiled = compileGroup(group, block.id);
      const visibleCompiled = compileGroup(redGroup, block.id);
      const summary = summarizeGroupItems(group, Boolean(activeMatcher.respectExplicitFlags && block.redacted), activeMatcher);
      const tokenCount = polarities.reduce((count, side) =>
        count + group.lanes[side].runs.reduce((acc, run) => acc + (run.kind === "tokens" ? run.items.length : 0), 0), 0);

      groups.push({
        id: group.id,
        blockId: block.id,
        blockLabel,
        title: group.title,
        ...(redGroup.note ? { note: redGroup.note } : {}),
        enabled: block.enabled && group.enabled,
        locked: block.locked || group.locked,
        redacted: summary.redacted,
        redactedItemCount: summary.redactedItemCount,
        positive: visibleCompiled.positive,
        negative: visibleCompiled.negative,
        tokenCount,
        approxPositiveTokens: estimateTokens(trueCompiled.positive),
        approxNegativeTokens: estimateTokens(trueCompiled.negative),
        items: summary.items,
      });
    }
  }
  return groups;
}

export function dumpAgentYaml(
  document: PromptDocument,
  accessMode: AxAccessMode,
  matcher: CompiledRedactionMatcher,
): string {
  const activeMatcher = normalizeProjectionMatcher(accessMode, matcher);
  const source = redactDocumentClone(document, activeMatcher);
  return stringify(source, { lineWidth: 0, aliasDuplicateObjects: false });
}
