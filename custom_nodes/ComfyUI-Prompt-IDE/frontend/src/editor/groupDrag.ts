import { effectiveContent, polarities } from "../document/model";
import type { GroupLocator, MoveGroupCommand, PromptBlock, PromptGroup } from "../document/types";
import { createDragChannel } from "./dragState";

export const GROUP_DRAG_MIME = "application/x-prompt-ide-group";

export type GroupDropPlacement = "before" | "after";

export interface GroupDropTarget {
  instanceId: string;
  groupId: string;
  placement: GroupDropPlacement;
}

const channel = createDragChannel<GroupLocator, GroupDropTarget>((source) => ({ ...source }));

export const activeGroupDrag = channel.drag;
export const activeGroupDrop = channel.drop;

export function startGroupDrag(source: GroupLocator): void {
  channel.start(source);
}

export function setGroupDrop(target: GroupDropTarget | null): void {
  channel.setDrop(target, (left, right) =>
    left.instanceId === right.instanceId
    && left.groupId === right.groupId
    && left.placement === right.placement);
}

export function endGroupDrag(): void {
  channel.end();
}

export function wasGroupRecentlyDragged(): boolean {
  return channel.wasRecentlyDragged();
}

function canMoveGroupAcrossBlocks(sourceBlock: PromptBlock, group: PromptGroup): boolean {
  if (sourceBlock.locked) return false;
  if (sourceBlock.kind !== "asset") return true;
  if (group.locked) return false;
  return polarities.every((side) =>
    group.lanes[side].runs.every((run) =>
      !run.locked && (run.kind !== "tokens" || run.items.every((item) => !item.locked)),
    ),
  );
}

export function computeGroupDropCommand(
  blocks: readonly PromptBlock[],
  source: GroupLocator,
  target: GroupDropTarget,
): MoveGroupCommand | null {
  const sourceBlock = blocks.find((block) => block.id === source.instanceId);
  const destBlock = blocks.find((block) => block.id === target.instanceId);
  if (!sourceBlock || !destBlock || sourceBlock.locked || destBlock.locked) return null;

  const sourceGroups = effectiveContent(sourceBlock).groups;
  const destGroups = effectiveContent(destBlock).groups;
  const sourceIndex = sourceGroups.findIndex((group) => group.id === source.groupId);
  const overIndex = destGroups.findIndex((group) => group.id === target.groupId);
  if (sourceIndex < 0 || overIndex < 0) return null;

  const sameBlock = sourceBlock.id === destBlock.id;
  if (!sameBlock && !canMoveGroupAcrossBlocks(sourceBlock, sourceGroups[sourceIndex]!)) return null;

  const afterGroupId = target.placement === "before"
    ? (destGroups[overIndex - 1]?.id ?? null)
    : target.groupId;

  if (sameBlock && (afterGroupId === source.groupId || (destGroups[sourceIndex - 1]?.id ?? null) === afterGroupId)) {
    return null;
  }

  return {
    type: "move-group",
    target: { instanceId: source.instanceId, groupId: source.groupId },
    afterGroupId,
    ...(sameBlock ? {} : { destinationInstanceId: destBlock.id }),
  };
}

export function computeAdjacentGroupMove(
  blocks: readonly PromptBlock[],
  source: GroupLocator,
  delta: -1 | 1,
): MoveGroupCommand | null {
  const sourceBlockIndex = blocks.findIndex((block) => block.id === source.instanceId);
  if (sourceBlockIndex < 0) return null;

  const sourceBlock = blocks[sourceBlockIndex]!;
  if (sourceBlock.locked) return null;

  const sourceGroups = effectiveContent(sourceBlock).groups;
  const sourceIndex = sourceGroups.findIndex((group) => group.id === source.groupId);
  if (sourceIndex < 0) return null;

  const nextIndex = sourceIndex + delta;
  if (nextIndex >= 0 && nextIndex < sourceGroups.length) {
    const afterGroupId = delta > 0
      ? sourceGroups[nextIndex]!.id
      : (sourceGroups[nextIndex - 1]?.id ?? null);
    return {
      type: "move-group",
      target: { instanceId: source.instanceId, groupId: source.groupId },
      afterGroupId,
    };
  }

  const group = sourceGroups[sourceIndex]!;
  if (!canMoveGroupAcrossBlocks(sourceBlock, group)) return null;

  for (let idx = sourceBlockIndex + delta; idx >= 0 && idx < blocks.length; idx += delta) {
    const candidate = blocks[idx]!;
    if (candidate.locked) continue;
    const destGroups = effectiveContent(candidate).groups;
    const afterGroupId = delta < 0 ? (destGroups.at(-1)?.id ?? null) : null;
    return {
      type: "move-group",
      target: { instanceId: source.instanceId, groupId: source.groupId },
      afterGroupId,
      destinationInstanceId: candidate.id,
    };
  }

  return null;
}
