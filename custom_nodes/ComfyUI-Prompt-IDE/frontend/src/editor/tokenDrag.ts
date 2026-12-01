import type { InsertTarget, ItemLocator, Polarity, PromptRun, TokenRun } from "../document/types";
import { createDragChannel } from "./dragState";

export const TOKEN_DRAG_MIME = "application/x-prompt-ide-token";

export type TokenDropTarget =
  | {
    kind: "item";
    instanceId: string;
    groupId: string;
    polarity: Polarity;
    runId: string;
    itemId: string;
    placement: "before" | "after";
  }
  | {
    kind: "lane";
    instanceId: string;
    groupId: string;
    polarity: Polarity;
  }
  | {
    kind: "group";
    instanceId: string;
    groupId: string;
  };

const channel = createDragChannel<ItemLocator, TokenDropTarget>((source) => ({ ...source }));

export const activeTokenDrag = channel.drag;
export const activeTokenDrop = channel.drop;

export function startTokenDrag(source: ItemLocator): void {
  channel.start(source);
}

export function setTokenDrop(target: TokenDropTarget | null): void {
  channel.setDrop(target, (current, next) =>
    current.kind === next.kind
    && current.instanceId === next.instanceId
    && current.groupId === next.groupId
    && (current.kind !== "item" || (next.kind === "item" && current.runId === next.runId && current.itemId === next.itemId && current.placement === next.placement))
    && (current.kind !== "lane" || (next.kind === "lane" && current.polarity === next.polarity)));
}

export function endTokenDrag(): void {
  channel.end();
}

export function wasRecentlyDragged(): boolean {
  return channel.wasRecentlyDragged();
}

export function computeRunDropTarget(
  source: ItemLocator,
  target: { instanceId: string; groupId: string; polarity: Polarity; run: TokenRun },
  overItemId: string,
  placement: "before" | "after",
): InsertTarget | null {
  const items = target.run.items;
  const overIndex = items.findIndex(({ id }) => id === overItemId);
  if (overIndex < 0) return null;

  const afterItemId = placement === "before" ? (items[overIndex - 1]?.id ?? null) : overItemId;
  const sameRun = source.instanceId === target.instanceId
    && source.groupId === target.groupId
    && source.polarity === target.polarity
    && source.runId === target.run.id;

  if (sameRun) {
    const sourceIndex = items.findIndex(({ id }) => id === source.itemId);
    if (afterItemId === source.itemId || (items[sourceIndex - 1]?.id ?? null) === afterItemId) {
      return null;
    }
  }

  return {
    instanceId: target.instanceId,
    groupId: target.groupId,
    polarity: target.polarity,
    runId: target.run.id,
    afterItemId,
  };
}

export function computeLaneAppendTarget(
  source: ItemLocator,
  target: { instanceId: string; groupId: string; polarity: Polarity; runs: readonly PromptRun[] },
): InsertTarget | null {
  const tokenRun = [...target.runs].reverse().find(
    (run): run is TokenRun => run.kind === "tokens" && !run.locked,
  );
  if (tokenRun) {
    const lastItemId = tokenRun.items.at(-1)?.id ?? null;
    const sameRun = source.instanceId === target.instanceId
      && source.groupId === target.groupId
      && source.polarity === target.polarity
      && source.runId === tokenRun.id;
    if (sameRun && lastItemId === source.itemId) return null;
    return {
      instanceId: target.instanceId,
      groupId: target.groupId,
      polarity: target.polarity,
      runId: tokenRun.id,
      afterItemId: lastItemId,
    };
  }
  return {
    instanceId: target.instanceId,
    groupId: target.groupId,
    polarity: target.polarity,
    runId: null,
    afterItemId: null,
  };
}
