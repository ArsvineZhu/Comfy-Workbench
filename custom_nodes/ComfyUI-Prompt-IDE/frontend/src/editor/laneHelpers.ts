import type { PromptGroupPreset } from "../document/groupCatalog";
import { resolveNode } from "../document/model";
import type { InsertTarget, Polarity, PromptDocument, PromptLane } from "../document/types";

export function laneLabel(polarity: Polarity): string {
  return polarity === "positive" ? "正面" : "负面";
}

export function lanePlaceholder(polarity: Polarity, guide?: PromptGroupPreset): string {
  const short = laneLabel(polarity);
  if (!guide) return `输入${short}标签或片段，Enter 添加…`;
  const hint = polarity === "positive" ? guide.positiveHint : guide.negativeHint;
  return hint ? `例：${hint}（Enter 添加）` : `输入${short}标签或片段，Enter 添加…`;
}

export function buildLaneAppendTarget(instanceId: string, groupId: string, polarity: Polarity, lane: PromptLane): InsertTarget {
  const run = lane.runs.at(-1);
  return {
    instanceId,
    groupId,
    polarity,
    ...(run?.kind === "tokens"
      ? { runId: run.id, afterItemId: run.items.at(-1)?.id ?? null }
      : { runId: null, afterItemId: null }),
  };
}

export function resolveLaneInsertTarget(
  document: PromptDocument,
  instanceId: string,
  groupId: string,
  polarity: Polarity,
): InsertTarget | null {
  const node = resolveNode(document, { kind: "lane", instanceId, groupId, polarity });
  return node?.lane ? buildLaneAppendTarget(instanceId, groupId, polarity, node.lane) : null;
}

export function laneStats(lane: PromptLane): { tokenCount: number; charCount: number } {
  let tokenCount = 0;
  let charCount = 0;
  for (const run of lane.runs) {
    if (run.kind === "opaque") {
      charCount += run.raw.length;
    } else {
      tokenCount += run.items.length;
      for (const item of run.items) charCount += item.raw.length;
    }
  }
  return { tokenCount, charCount };
}
