import { effectiveContent, newId, polarities, same } from "./model";
import type {
  AssetComparison, AssetDifference, AssetSnapshot, GroupLocator, PromptAsset, PromptContent, PromptDocument,
} from "./types";

export { effectiveContent } from "./model";

function byIdArray(value: unknown): value is Array<{ id: string }> {
  return Array.isArray(value) && value.every((entry) => entry && typeof entry.id === "string");
}

function diff(path: string, base: unknown, local: unknown, incoming: unknown, results: AssetDifference[]) {
  if (same(base, local) && same(base, incoming)) return;
  if (byIdArray(base) && byIdArray(local) && byIdArray(incoming)) {
    const ids = new Set([...base, ...local, ...incoming].map((entry) => entry.id));
    const common = new Set([...ids].filter((id) => [base, local, incoming].every((entries) => entries.some((entry) => entry.id === id))));
    const orders = [base, local, incoming].map((entries) => entries.filter((entry) => common.has(entry.id)).map((entry) => entry.id));
    for (const id of ids) {
      const target = `${path}/${id}`;
      const [b, l, r] = [base, local, incoming].map((entries) => entries.find((entry) => entry.id === id));
      diff(target, b, l, r, results);
      if (common.has(id)) {
        const [baseIndex, localIndex, incomingIndex] = orders.map((order) => order.indexOf(id));
        if (baseIndex !== localIndex || baseIndex !== incomingIndex) {
          results.push({ path: target, kind: "moved", base: baseIndex, local: localIndex, incoming: incomingIndex });
        }
      }
    }
    return;
  }
  const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
  if (isObject(base) && isObject(local) && isObject(incoming)) {
    for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(incoming)])) {
      diff(`${path}/${key}`, base[key], local[key], incoming[key], results);
    }
    return;
  }
  results.push({
    path, kind: base === undefined ? "added" : local === undefined || incoming === undefined ? "removed" : "changed",
    base, local, incoming,
  });
}

export function compareAssetRevision(document: PromptDocument, instanceId: string, incoming: AssetSnapshot): AssetComparison {
  const block = document.blocks.find((candidate) => candidate.id === instanceId);
  if (block?.kind !== "asset") throw new Error("请选择有效的资产实例。");
  const base = block.pinned;
  const local = effectiveContent(block);
  const differences: AssetDifference[] = [];
  diff("", base.asset.content, local, incoming.asset.content, differences);
  return { instanceId, base, local, incoming, differences };
}

export function forkDocument(document: PromptDocument, context: { documentId: string; title: string }): PromptDocument {
  return { ...structuredClone(document), id: context.documentId, title: context.title };
}

export function extractAsset(document: PromptDocument, selection: GroupLocator[], context: { assetId: string; title: string }): PromptAsset {
  const content: PromptContent = { groupSeparator: { ...document.blockSeparator }, groups: [] };
  const groupIds = new Set<string>();
  const runIds = new Set<string>();
  const itemIds = new Set<string>();
  function unique(id: string, seen: Set<string>): string {
    const result = seen.has(id) ? newId() : id;
    seen.add(result);
    return result;
  }
  for (const block of document.blocks) {
    const source = effectiveContent(block);
    let first = true;
    for (const original of source.groups) {
      if (!selection.some((where) => where.instanceId === block.id && where.groupId === original.id)) continue;
      const group = structuredClone(original);
      group.id = unique(group.id, groupIds);
      for (const side of polarities) {
        if (first) group.before[side] = block.before[side] ?? document.blockSeparator[side];
        else group.before[side] ??= source.groupSeparator[side];
        for (const run of group.lanes[side].runs) {
          run.id = unique(run.id, runIds);
          if (run.kind === "tokens") for (const item of run.items) item.id = unique(item.id, itemIds);
        }
      }
      first = false;
      content.groups.push(group);
    }
  }
  if (!content.groups.length) throw new Error("请至少选择一个要保存的分组。");
  return {
    kind: "prompt-ide.asset", id: context.assetId, title: context.title,
    content, description: "", tags: [], references: structuredClone(document.references),
  };
}
