import { importRawPrompt } from "./compile";
import {
  deduplicateGroupIds, descendants, effectiveContent, lockPath, newBlock, newGroup,
  newItem, newTokenRun, pair, resolveNode, same,
} from "./model";
import { decimalWeight, inspectWeight, replaceOuterWeight, validRange } from "./raw";
import { DocumentFormatError, validateDocument } from "./validate";
import type {
  AssetSnapshot, EditCommand, EditContext, EditRejection, EditResult, EditableLocator, InsertTarget,
  MoveGroupCommand, NodeLocator, PromptBlock, PromptContent, PromptDocument, PromptItem, PromptRun,
  ResetOverrideCommand, SplitRawRunCommand,
} from "./types";

class Rejected extends Error {
  constructor(readonly reason: EditRejection) { super(reason.message); }
}

function reject(code: EditRejection["code"], message: string, targets: NodeLocator[] = []): never {
  throw new Rejected({ code, message, targets });
}

function requireNode(document: PromptDocument, target: NodeLocator) {
  return resolveNode(document, target) ?? reject("TARGET_MISSING", "找不到指定的编辑目标。", [target]);
}

function requireUnlocked(document: PromptDocument, target: NodeLocator, includeChildren: boolean) {
  const locks = (includeChildren ? descendants(document, target) : [target]).flatMap((node) => lockPath(document, node));
  if (locks.length) reject("LOCKED_TARGET", "请先解锁目标内容，或选择其他分组。", locks.filter((lock, index) =>
    locks.findIndex((other) => same(other, lock)) === index));
}

function editable(document: PromptDocument, target: NodeLocator, includeChildren = false) {
  const node = requireNode(document, target);
  requireUnlocked(document, target, includeChildren);
  return node;
}

function editContent(block: PromptBlock): PromptContent {
  if (block.kind === "local") return block.content;
  return block.working ??= structuredClone(block.pinned.asset.content);
}

function position<T extends { id: string }>(entries: T[], after: string | null, target: NodeLocator): number {
  if (after === null) return 0;
  const index = entries.findIndex((entry) => entry.id === after);
  if (index < 0) reject("TARGET_MISSING", "找不到指定的插入位置。", [target]);
  return index + 1;
}

function remove<T extends { id: string }>(list: T[], id: string): T | undefined {
  const index = list.findIndex((entry) => entry.id === id);
  return index < 0 ? undefined : list.splice(index, 1)[0];
}

function prepareInsert(document: PromptDocument, target: InsertTarget) {
  const laneTarget: NodeLocator = { kind: "lane", instanceId: target.instanceId, groupId: target.groupId, polarity: target.polarity };
  if (target.runId === null) {
    editable(document, laneTarget);
    if (target.afterItemId !== null) reject("TARGET_MISSING", "新片段没有可用的词条位置。", [laneTarget]);
    return;
  }
  const runTarget: NodeLocator = { ...laneTarget, kind: "run", runId: target.runId };
  const { run } = editable(document, runTarget);
  if (run?.kind !== "tokens") reject("TARGET_NOT_TOKEN_RUN", "请先拆分原文片段，或把词条添加到侧末尾。", [runTarget]);
  position(run.items, target.afterItemId, runTarget);
}

function insert(document: PromptDocument, target: InsertTarget, items: PromptItem[], context: EditContext): NodeLocator {
  const laneTarget = { kind: "lane", instanceId: target.instanceId, groupId: target.groupId, polarity: target.polarity } as const;
  editContent(requireNode(document, laneTarget).block);
  const lane = requireNode(document, laneTarget).lane!;
  const run = target.runId === null
    ? newTokenRun(context.newId())
    : lane.runs.find((candidate) => candidate.id === target.runId)!;
  if (run.kind !== "tokens") reject("TARGET_NOT_TOKEN_RUN", "目标片段不是词条片段。", [laneTarget]);
  const runTarget = { ...laneTarget, kind: "run", runId: run.id } as const;
  if (target.runId === null) lane.runs.push(run);
  run.items.splice(position(run.items, target.afterItemId, runTarget), 0, ...items);
  return items[0] ? { ...runTarget, kind: "item", itemId: items[0].id } : runTarget;
}

function setRaw(entry: PromptItem | Extract<PromptRun, { kind: "opaque" }>, raw: string, direct: boolean) {
  if (entry.raw === raw) return;
  entry.raw = raw;
  if ("interpretation" in entry && direct) entry.interpretation = { kind: "opaque" };
  if (entry.origin.kind === "import") delete entry.origin.originalRange;
}

function editRaw(document: PromptDocument, target: EditableLocator, raw: string) {
  const address: NodeLocator = target.kind === "item" ? target : {
    kind: "run", instanceId: target.instanceId, groupId: target.groupId, polarity: target.polarity, runId: target.runId,
  };
  editContent(editable(document, address).block);
  const { run, item } = requireNode(document, address);
  if (item) setRaw(item, raw, true);
  else if (run?.kind === "opaque") setRaw(run, raw, true);
  else reject("TARGET_MISSING", "找不到原文片段。", [address]);
  return address;
}

function split(document: PromptDocument, command: SplitRawRunCommand, context: EditContext): NodeLocator {
  const target = { ...command.target, kind: "run" } as const;
  editContent(editable(document, target).block);
  const { run, lane } = requireNode(document, target);
  const { partition } = command;
  if (run?.kind !== "opaque" || partition.sourceRaw !== run.raw) {
    reject("INVALID_PARTITION", "原文已变化，请重新预览拆分。", [target]);
  }
  const raw = run.raw;
  let end = 0;
  const intervals = [partition.prefix, ...partition.items.flatMap((item) => [item.before, item.raw]), partition.suffix];
  for (const range of intervals) {
    if (range.start !== end || !validRange(raw, range)) reject("INVALID_PARTITION", "拆分区间应连续覆盖原文。", [target]);
    end = range.end;
  }
  const firstItem = partition.items[0];
  if (end !== raw.length || !firstItem || firstItem.before.start !== firstItem.before.end
      || partition.items.some((entry) => entry.raw.start === entry.raw.end)) {
    reject("INVALID_PARTITION", "拆分区间应连续覆盖原文并包含非空词条。", [target]);
  }
  const slice = (range: { start: number; end: number }) => raw.slice(range.start, range.end);
  lane!.runs[lane!.runs.indexOf(run)] = {
    id: run.id, kind: "tokens", before: run.before, enabled: run.enabled, locked: run.locked, origin: run.origin,
    separator: ", ", prefix: slice(partition.prefix), suffix: slice(partition.suffix),
    items: partition.items.map((item) => {
      const origin = structuredClone(run.origin);
      if (origin.kind === "import" && origin.originalRange) {
        const baseOffset = origin.originalRange.start;
        origin.originalRange = { start: baseOffset + item.raw.start, end: baseOffset + item.raw.end };
      }
      return { ...newItem({ raw: slice(item.raw), interpretation: item.interpretation, origin }, context.newId()), before: slice(item.before) };
    }),
  };
  return target;
}

type Restorable = Exclude<NodeLocator, { kind: "block" | "lane" }>;

function objectId(address: Restorable): string {
  if (address.kind === "item") return address.itemId;
  return address.kind === "run" ? address.runId : address.groupId;
}

function containerAddress(address: Restorable): NodeLocator {
  const { instanceId, groupId } = address;
  if (address.kind === "group") return { kind: "block", instanceId };
  if (address.kind === "run") return { kind: "lane", instanceId, groupId, polarity: address.polarity };
  return { kind: "run", instanceId, groupId, polarity: address.polarity, runId: address.runId };
}

type ContentObject = PromptContent["groups"][number] | PromptRun | PromptItem;
function groupOf(document: PromptDocument, address: NodeLocator): ContentObject[] | null {
  const resolved = resolveNode(document, address);
  if (!resolved) return null;
  if (address.kind === "block") return effectiveContent(resolved.block).groups;
  if (address.kind === "lane") return resolved.lane!.runs;
  if (resolved.run?.kind === "tokens") return resolved.run.items;
  return null;
}

function findAddress(document: PromptDocument, target: Restorable): Restorable | undefined {
  return descendants(document, { kind: "block", instanceId: target.instanceId }).find(
    (address): address is Restorable => address.kind === target.kind && objectId(address as Restorable) === objectId(target),
  );
}

function reset(document: PromptDocument, target: ResetOverrideCommand["target"]): NodeLocator {
  const blockAddress = { kind: "block", instanceId: target.instanceId } as const;
  const { block } = requireNode(document, blockAddress);
  if (block.kind !== "asset") reject("SOURCE_IS_LOCAL", "本地分组没有资产原值。", [target]);
  if (target.kind === "block") {
    if (block.working) requireUnlocked(document, target, true);
    block.working = null;
    return target;
  }
  const pinnedDocument = { ...document, blocks: [{ ...block, working: null }] };
  const currentAddress = findAddress(document, target);
  const pinnedAddress = findAddress(pinnedDocument, target);
  if (!currentAddress && !pinnedAddress) reject("TARGET_MISSING", "找不到可以恢复的对象。", [target]);
  const id = objectId(target);
  if (currentAddress) editable(document, currentAddress, true);
  if (pinnedAddress) editable(document, containerAddress(pinnedAddress));
  editContent(block);
  if (currentAddress) remove(groupOf(document, containerAddress(currentAddress))!, id);
  if (pinnedAddress) {
    const container = containerAddress(pinnedAddress);
    const pinned = groupOf(pinnedDocument, container)!;
    const current = groupOf(document, container);
    if (!current) reject("TARGET_MISSING", "请先恢复固定快照中的父级。", [container]);
    const originalIndex = pinned.findIndex((object) => object.id === id);
    const pinnedItem = pinned[originalIndex];
    if (pinnedItem === undefined) reject("TARGET_MISSING", "找不到可以恢复的原始对象。", [target]);
    const predecessor = pinned.slice(0, originalIndex).findLast((entry) => current.some((candidate) => candidate.id === entry.id));
    current.splice(position(current, predecessor?.id ?? null, container), 0, structuredClone(pinnedItem));
  }
  return pinnedAddress ?? containerAddress(currentAddress!);
}

function replacePreset(document: PromptDocument, instanceId: string, snapshot: AssetSnapshot) {
  const target = { kind: "block", instanceId } as const;
  const { block } = editable(document, target, true);
  if (block.kind !== "asset") reject("SOURCE_IS_LOCAL", "请选择要替换的资产实例。", [target]);
  block.pinned = snapshot;
  block.working = null;
  return target;
}

function moveGroupBetweenBlocks(document: PromptDocument, command: MoveGroupCommand, context: EditContext): NodeLocator {
  const target = { ...command.target, kind: "group" } as const;
  const sourceNode = requireNode(document, target);
  const destInstanceId = command.destinationInstanceId ?? target.instanceId;
  if (destInstanceId === target.instanceId) {
    const { block } = editable(document, { kind: "block", instanceId: target.instanceId });
    const list = editContent(block).groups;
    const prior = list[list.findIndex((entry) => entry.id === target.groupId) - 1]?.id ?? null;
    if (command.afterGroupId === target.groupId || prior === command.afterGroupId) return target;
    const group = remove(list, target.groupId);
    if (!group) reject("TARGET_MISSING", "找不到指定的分组。", [target]);
    group.before = pair(() => null);
    list.splice(position(list, command.afterGroupId, target), 0, group);
    return target;
  }
  const { block: sourceBlock } = editable(document, { kind: "block", instanceId: target.instanceId });
  if (sourceNode.block.kind === "asset") requireUnlocked(document, target, true);
  const destBlockTarget = { kind: "block", instanceId: destInstanceId } as const;
  const { block: destBlock } = editable(document, destBlockTarget);
  const destList = editContent(destBlock).groups;
  const insertAt = position(destList, command.afterGroupId, destBlockTarget);
  const sourceList = editContent(sourceBlock).groups;
  const group = remove(sourceList, target.groupId);
  if (!group) reject("TARGET_MISSING", "找不到指定的分组。", [target]);
  group.before = pair(() => null);
  deduplicateGroupIds(group, destList, context.newId);
  destList.splice(insertAt, 0, group);
  if (sourceBlock.kind === "local" && sourceList.length === 0) remove(document.blocks, sourceBlock.id);
  return { kind: "group", instanceId: destInstanceId, groupId: group.id };
}

function apply(document: PromptDocument, command: EditCommand, context: EditContext): NodeLocator | undefined {
  switch (command.type) {
    case "insert-items": {
      prepareInsert(document, command.target);
      if (!command.items.length) return;
      return insert(document, command.target, command.items.map((item) => newItem(item, context.newId())), context);
    }
    case "edit-raw": return editRaw(document, command.target, command.raw);
    case "set-weight": {
      const target = { ...command.target, kind: "item" } as const;
      editContent(editable(document, target).block);
      const { item } = requireNode(document, target);
      const raw = item!.raw;
      const number = command.value === null ? null : decimalWeight(command.value);
      if (command.value !== null && number === null) reject("INVALID_WEIGHT", "请输入有限的非负十进制权重。", [target]);
      if (command.mode === "wrap") {
        if (command.value === null) reject("INVALID_WEIGHT", "整体加权需要一个权重。", [target]);
        setRaw(item!, `(${raw}:${command.value})`, false);
      } else {
        const inspection = inspectWeight(raw);
        if (inspection.kind !== "outer-weight") reject("INVALID_WEIGHT", "没有可编辑的最外层权重，可以选择整体加权。", [target]);
        const next = replaceOuterWeight(raw, inspection, command.value);
        if (next !== raw) setRaw(item!, next, false);
      }
      return target;
    }
    case "set-enabled":
    case "set-locked":
    case "set-redacted": {
      const target = command.target;
      const { block } = requireNode(document, target);
      if (target.kind !== "block") editContent(block);
      const { item, run, lane, group } = requireNode(document, target);
      const object = target.kind === "lane" ? lane! : item ?? run ?? group ?? block;
      if (command.type === "set-enabled") {
        if (object.enabled === command.enabled) return target;
        requireUnlocked(document, target, true);
        object.enabled = command.enabled;
      } else if (command.type === "set-locked") {
        if ("locked" in object) object.locked = command.locked;
      } else {
        const redactedObject = item ?? run ?? group ?? block;
        if (command.redacted) redactedObject.redacted = true;
        else delete redactedObject.redacted;
      }
      return target;
    }
    case "remove": {
      const target = command.target;
      const { block } = editable(document, target, true);
      if (target.kind === "block") remove(document.blocks, block.id);
      else {
        const content = editContent(block);
        const { lane, run } = requireNode(document, target);
        if (target.kind === "group") remove(content.groups, target.groupId);
        else if (target.kind === "run") remove(lane!.runs, target.runId);
        else if (run?.kind === "tokens") remove(run.items, target.itemId);
      }
      return;
    }
    case "move-item": {
      const source = { ...command.source, kind: "item" } as const;
      const origin = editable(document, source);
      prepareInsert(document, command.target);
      const { instanceId, groupId, polarity, runId, afterItemId } = command.target;
      const sameRun = instanceId === source.instanceId && groupId === source.groupId
        && polarity === source.polarity && runId === source.runId;
      if (sameRun && afterItemId === source.itemId) return source;
      editContent(origin.block);
      const { run } = requireNode(document, source);
      if (run?.kind !== "tokens") reject("TARGET_NOT_TOKEN_RUN", "找不到移动来源的词条。", [source]);
      const oldIndex = run.items.findIndex((entry) => entry.id === source.itemId);
      if (sameRun && (run.items[oldIndex - 1]?.id ?? null) === afterItemId) return source;
      const item = remove(run.items, source.itemId);
      if (!item) reject("TARGET_MISSING", "找不到移动来源的词条。", [source]);
      item.before = null;
      if (instanceId !== source.instanceId) item.id = context.newId();
      return insert(document, command.target, [item], context);
    }
    case "move-group":
      return moveGroupBetweenBlocks(document, command, context);
    case "move-block": {
      const target = { kind: "block", instanceId: command.instanceId } as const;
      editable(document, target);
      const list = document.blocks;
      const prior = list[list.findIndex((entry) => entry.id === command.instanceId) - 1]?.id ?? null;
      if (command.afterInstanceId === command.instanceId || prior === command.afterInstanceId) return target;
      const block = remove(list, command.instanceId);
      if (!block) reject("TARGET_MISSING", "找不到指定的区块。", [target]);
      block.before = pair(() => null);
      list.splice(position(list, command.afterInstanceId, target), 0, block);
      return target;
    }
    case "insert-block": {
      const payload = command.payload;
      const base = newBlock(context.newId());
      const target = { kind: "block", instanceId: base.id } as const;
      const block: PromptBlock = payload.kind === "asset"
        ? { ...base, kind: "asset", slot: payload.slot ?? null, pinned: payload.snapshot, working: null }
        : { ...base, kind: "local", label: payload.label, content: {
          groupSeparator: pair(() => "\n"), groups: payload.groups.map((group) => newGroup(group, context.newId)),
        } };
      document.blocks.splice(position(document.blocks, command.afterInstanceId, target), 0, block);
      return target;
    }
    case "insert-group": {
      const target = { kind: "block", instanceId: command.instanceId } as const;
      const { block } = editable(document, target);
      const content = editContent(block);
      const group = newGroup(command.group, context.newId);
      content.groups.splice(position(content.groups, command.afterGroupId, target), 0, group);
      return { ...target, kind: "group", groupId: group.id };
    }
    case "set-metadata": {
      if (command.target.kind === "document" && "title" in command) document.title = command.title;
      else if (command.target.kind === "block" && "label" in command) {
        const { block } = requireNode(document, command.target);
        block.label = command.label;
        block.slot = command.slot;
      } else if (command.target.kind === "group" && "scope" in command) {
        editContent(requireNode(document, command.target).block);
        Object.assign(requireNode(document, command.target).group!, {
          title: command.title, scope: command.scope, categories: command.categories,
          ...(command.note === undefined ? {} : { note: command.note }),
        });
      } else if (command.target.kind === "item" && "categories" in command) {
        editContent(requireNode(document, command.target).block);
        requireNode(document, command.target).item!.categories = command.categories;
      }
      return command.target.kind === "document" ? undefined : command.target;
    }
    case "split-raw-run": return split(document, command, context);
    case "replace-preset": return replacePreset(document, command.instanceId, command.snapshot);
    case "reset-override": return reset(document, command.target);
    case "replace-entire-prompt": {
      for (const block of document.blocks) requireUnlocked(document, { kind: "block", instanceId: block.id }, true);
      const inserted = importRawPrompt({ positive: command.positive, negative: command.negative, origin: pair(() => ({ kind: "manual" })) },
        { ...context, documentId: document.id, title: document.title });
      const block = inserted.blocks[0];
      if (!block) reject("INVALID_DOCUMENT", "无法创建自由文本分组。");
      block.label = "自由文本";
      const group = effectiveContent(block).groups[0];
      if (!group) reject("INVALID_DOCUMENT", "无法创建自由文本分组。");
      group.title = "自由文本";
      document.blocks = inserted.blocks;
      return { kind: "group", instanceId: block.id, groupId: group.id };
    }
  }
}

export function applyCommand(document: PromptDocument, command: EditCommand, context: EditContext): EditResult {
  try {
    const next = structuredClone(document);
    const focus = apply(next, structuredClone(command), context);
    for (const block of next.blocks) {
      if (block.kind === "asset" && same(block.working, block.pinned.asset.content)) block.working = null;
    }
    validateDocument(next);
    const changed = !same(document, next);
    const removed = command.type === "remove" ? command.target : undefined;
    const moved = command.type === "move-item"
      ? { kind: "item" as const, ...command.source }
      : command.type === "move-group"
        ? { kind: "group" as const, ...command.target }
        : undefined;
    const affected = changed ? [removed ?? moved, focus].filter((target): target is NodeLocator => Boolean(target)) : [];
    return { ok: true, change: { document: changed ? next : document, changed, affected, focus } };
  } catch (error) {
    if (error instanceof Rejected) return { ok: false, reason: error.reason };
    if (error instanceof DocumentFormatError) {
      return { ok: false, reason: { code: "INVALID_DOCUMENT", message: error.message, targets: [] } };
    }
    throw error;
  }
}
