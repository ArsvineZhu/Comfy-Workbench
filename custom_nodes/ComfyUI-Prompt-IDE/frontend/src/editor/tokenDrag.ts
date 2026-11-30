import { shallowRef } from "vue";
import type { InsertTarget, ItemLocator, Polarity, PromptRun, TokenRun } from "../document/types";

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

export const activeTokenDrag = shallowRef<ItemLocator | null>(null);
export const activeTokenDrop = shallowRef<TokenDropTarget | null>(null);

let lastDragEndAt = -Infinity;

export function startTokenDrag(source: ItemLocator): void {
  activeTokenDrag.value = { ...source };
  activeTokenDrop.value = null;
}

export function setTokenDrop(target: TokenDropTarget | null): void {
  const current = activeTokenDrop.value;
  if (current === target) return;
  if (
    current && target && current.kind === target.kind && current.instanceId === target.instanceId
    && current.groupId === target.groupId
    && (current.kind !== "item" || (target.kind === "item" && current.runId === target.runId && current.itemId === target.itemId && current.placement === target.placement))
    && (current.kind !== "lane" || (target.kind === "lane" && current.polarity === target.polarity))
  ) {
    return;
  }
  activeTokenDrop.value = target;
}

export function endTokenDrag(): void {
  if (activeTokenDrag.value !== null || activeTokenDrop.value !== null) {
    lastDragEndAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  }
  activeTokenDrag.value = null;
  activeTokenDrop.value = null;
}

export function wasRecentlyDragged(): boolean {
  if (activeTokenDrag.value !== null) return true;
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  return now - lastDragEndAt < 140;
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
