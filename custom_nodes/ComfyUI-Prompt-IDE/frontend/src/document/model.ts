import type {
  BlockBase, GroupDraft, ItemDraft, NodeLocator, Pair, Polarity, PromptBlock, PromptContent,
  PromptDocument, PromptGroup, PromptItem, PromptLane, PromptRun, TokenRun,
} from "./types";

export const polarities = ["positive", "negative"] as const;

export function pair<T>(callback: (polarity: Polarity) => T): Pair<T> {
  return { positive: callback("positive"), negative: callback("negative") };
}

export function newId(): string {
  // A portable ComfyUI install can be opened over HTTP on a local network.
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function same(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((value, index) => same(value, right[index]));
  }
  if (Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length
    && Object.keys(a).every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
}

export function effectiveContent(block: PromptBlock): PromptContent {
  return block.kind === "asset" ? block.working ?? block.pinned.asset.content : block.content;
}

export function blockDisplayLabel(block: PromptBlock): string {
  return block.label || (block.kind === "asset" ? block.pinned.asset.title : "本地分组");
}

function claimUniqueId(id: string, used: Set<string>, makeId: () => string): string {
  const next = used.has(id) ? makeId() : id;
  used.add(next);
  return next;
}

/** Reassigns conflicting group, run, and item IDs inside `group` against existing `existing` groups. */
export function deduplicateGroupIds(group: PromptGroup, existing: readonly PromptGroup[], makeId: () => string): void {
  const usedGroups = new Set<string>();
  const usedRuns = new Set<string>();
  const usedItems = new Set<string>();
  for (const entry of existing) {
    usedGroups.add(entry.id);
    for (const side of polarities) {
      for (const run of entry.lanes[side].runs) {
        usedRuns.add(run.id);
        if (run.kind === "tokens") {
          for (const item of run.items) usedItems.add(item.id);
        }
      }
    }
  }
  group.id = claimUniqueId(group.id, usedGroups, makeId);
  for (const side of polarities) {
    for (const run of group.lanes[side].runs) {
      run.id = claimUniqueId(run.id, usedRuns, makeId);
      if (run.kind === "tokens") {
        for (const item of run.items) item.id = claimUniqueId(item.id, usedItems, makeId);
      }
    }
  }
}

export function newBlock(id: string): BlockBase {
  return { id, label: null, slot: null, enabled: true, locked: false, before: pair(() => null) };
}

export function newItem(draft: ItemDraft, id: string): PromptItem {
  return {
    id, raw: draft.raw, enabled: true, locked: false, before: null,
    interpretation: draft.interpretation ?? { kind: "opaque" },
    origin: draft.origin ?? { kind: "manual" }, categories: draft.categories ?? [],
  };
}

export function newTokenRun(id: string, items: PromptItem[] = []): TokenRun {
  return {
    id, items, kind: "tokens", enabled: true, locked: false, before: null,
    origin: { kind: "manual" }, prefix: "", suffix: "", separator: ", ",
  };
}

export function newGroup(draft: GroupDraft, id: () => string): PromptGroup {
  return {
    id: id(), title: draft.title, scope: draft.scope, categories: draft.categories,
    enabled: true, locked: false, before: pair(() => null),
    lanes: pair((side) => ({
      enabled: true,
      separator: ", ",
      runs: draft.items[side].length ? [newTokenRun(id(), draft.items[side].map((item) => newItem(item, id())))] : [],
    })),
  };
}

export interface ResolvedNode {
  block: PromptBlock;
  group?: PromptGroup;
  lane?: PromptLane;
  run?: PromptRun;
  item?: PromptItem;
}

export function resolveNode(document: PromptDocument, address: NodeLocator): ResolvedNode | null {
  const block = document.blocks.find((entry) => entry.id === address.instanceId);
  if (!block) return null;
  if (address.kind === "block") return { block };
  const group = effectiveContent(block).groups.find((entry) => entry.id === address.groupId);
  if (!group) return null;
  if (address.kind === "group") return { block, group };
  const lane = group.lanes[address.polarity];
  if (address.kind === "lane") return { block, group, lane };
  const run = lane.runs.find((entry) => entry.id === address.runId);
  if (!run) return null;
  if (address.kind === "run") return { block, group, lane, run };
  const item = run.kind === "tokens" && run.items.find((entry) => entry.id === address.itemId);
  return item ? { block, group, lane, run, item } : null;
}

export function lockPath(document: PromptDocument, address: NodeLocator): NodeLocator[] {
  const resolved = resolveNode(document, address);
  if (!resolved) return [];
  const { block, group, run, item } = resolved;
  const instanceId = block.id;
  const result: NodeLocator[] = [];
  if (block.locked) result.push({ kind: "block", instanceId });
  if (group?.locked) result.push({ kind: "group", instanceId, groupId: group.id });
  if ("polarity" in address && group && run) {
    const lane = { instanceId, groupId: group.id, polarity: address.polarity };
    if (run.locked) result.push({ kind: "run", ...lane, runId: run.id });
    if (item?.locked) result.push({ kind: "item", ...lane, runId: run.id, itemId: item.id });
  }
  return result;
}

export function redactedPath(document: PromptDocument, address: NodeLocator): NodeLocator[] {
  const resolved = resolveNode(document, address);
  if (!resolved) return [];
  const { block, group, run, item } = resolved;
  const instanceId = block.id;
  const result: NodeLocator[] = [];
  if (block.redacted) result.push({ kind: "block", instanceId });
  if (group?.redacted) result.push({ kind: "group", instanceId, groupId: group.id });
  if ("polarity" in address && group && run) {
    const lane = { instanceId, groupId: group.id, polarity: address.polarity };
    if (run.redacted) result.push({ kind: "run", ...lane, runId: run.id });
    if (item?.redacted) result.push({ kind: "item", ...lane, runId: run.id, itemId: item.id });
  }
  return result;
}

export function descendants(document: PromptDocument, address: NodeLocator): NodeLocator[] {
  const resolved = resolveNode(document, address);
  if (!resolved) return [];
  const { block, group, lane, run, item } = resolved;
  const instanceId = block.id;
  const result = [address];
  if (item) return result;
  for (const entry of group ? [group] : effectiveContent(block).groups) {
    const groupId = entry.id;
    if (!group) result.push({ kind: "group", instanceId, groupId });
    for (const polarity of "polarity" in address ? [address.polarity] : polarities) {
      const location = { instanceId, groupId, polarity };
      for (const fragment of run ? [run] : (lane ?? entry.lanes[polarity]).runs) {
        const runId = fragment.id;
        if (!run) result.push({ kind: "run", ...location, runId });
        if (fragment.kind === "tokens") {
          for (const token of fragment.items) result.push({ kind: "item", ...location, runId, itemId: token.id });
        }
      }
    }
  }
  return result;
}
