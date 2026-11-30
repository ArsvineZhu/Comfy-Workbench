import { describe, expect, test } from "vitest";
import { applyCommand } from "../document/commands";
import { freezeDocument, importRawPrompt } from "../document/compile";
import { effectiveContent, newId } from "../document/model";
import { createDocumentStore } from "../document/store";
import type { ItemLocator, TokenRun } from "../document/types";
import {
  activeTokenDrag,
  activeTokenDrop,
  computeLaneAppendTarget,
  computeRunDropTarget,
  endTokenDrag,
  setTokenDrop,
  startTokenDrag,
  wasRecentlyDragged,
} from "./tokenDrag";

function fixtureTokenContext() {
  const seed = importRawPrompt(
    { positive: "", negative: "", origin: { positive: { kind: "manual" }, negative: { kind: "manual" } } },
    { documentId: newId(), title: "拖拽测试", newId },
  );
  const inserted = applyCommand(
    seed,
    {
      type: "insert-block",
      afterInstanceId: seed.blocks[0]?.id ?? null,
      payload: {
        kind: "local",
        label: "分组区",
        groups: [
          {
            title: "角色",
            scope: { key: "character", label: "角色" },
            categories: [],
            items: {
              positive: ["1girl", "solo", "long hair", "blue eyes"].map((raw) => ({ raw, origin: { kind: "manual" } })),
              negative: [],
            },
          },
          {
            title: "光影",
            scope: { key: "lighting", label: "光影" },
            categories: [],
            items: {
              positive: [{ raw: "rim light", origin: { kind: "manual" } }],
              negative: [],
            },
          },
        ],
      },
    },
    { newId },
  );
  if (!inserted.ok) throw new Error(inserted.reason.message);

  const document = inserted.change.document;
  const block = document.blocks.find((candidate) => candidate.kind === "local" && effectiveContent(candidate).groups.length === 2);
  if (!block) throw new Error("Expected two-group local block");
  const groups = effectiveContent(block).groups;
  const firstGroup = groups[0];
  const secondGroup = groups[1];
  const run = firstGroup?.lanes.positive.runs.find((candidate): candidate is TokenRun => candidate.kind === "tokens" && candidate.items.length === 4);
  if (!firstGroup || !secondGroup || !run) throw new Error("Expected populated token run and second group");

  return { document, instanceId: block.id, firstGroup, secondGroup, run };
}

describe("token drag helpers and move-item integration", () => {
  test("computes run drop targets accurately and suppresses self no-ops", () => {
    const { instanceId, firstGroup, run } = fixtureTokenContext();
    const first = run.items[0]!;
    const second = run.items[1]!;
    const third = run.items[2]!;
    const fourth = run.items[3]!;
    const source: ItemLocator = {
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      itemId: second.id,
    };
    const target = { instanceId, groupId: firstGroup.id, polarity: "positive" as const, run };

    expect(computeRunDropTarget(source, target, second.id, "before")).toBeNull();
    expect(computeRunDropTarget(source, target, second.id, "after")).toBeNull();
    expect(computeRunDropTarget(source, target, first.id, "after")).toBeNull();
    expect(computeRunDropTarget(source, target, third.id, "before")).toBeNull();

    expect(computeRunDropTarget(source, target, first.id, "before")).toEqual({
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      afterItemId: null,
    });

    expect(computeRunDropTarget(source, target, third.id, "after")).toEqual({
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      afterItemId: third.id,
    });

    expect(computeRunDropTarget(source, target, fourth.id, "before")).toEqual({
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      afterItemId: third.id,
    });
  });

  test("computes lane append targets and supports opaque/empty lanes as well as same-run suppression", () => {
    const { instanceId, firstGroup, secondGroup, run } = fixtureTokenContext();
    const last = run.items.at(-1)!;
    const earlier = run.items[0]!;

    const lastSource: ItemLocator = {
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      itemId: last.id,
    };
    expect(computeLaneAppendTarget(lastSource, {
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runs: firstGroup.lanes.positive.runs,
    })).toBeNull();

    const firstSource: ItemLocator = { ...lastSource, itemId: earlier.id };
    expect(computeLaneAppendTarget(firstSource, {
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runs: firstGroup.lanes.positive.runs,
    })).toEqual({
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      afterItemId: last.id,
    });

    const secondRun = secondGroup.lanes.positive.runs.find((candidate): candidate is TokenRun => candidate.kind === "tokens" && !candidate.locked);
    if (!secondRun) throw new Error("Expected token run in secondGroup");
    expect(computeLaneAppendTarget(firstSource, {
      instanceId,
      groupId: secondGroup.id,
      polarity: "positive",
      runs: secondGroup.lanes.positive.runs,
    })).toEqual({
      instanceId,
      groupId: secondGroup.id,
      polarity: "positive",
      runId: secondRun.id,
      afterItemId: secondRun.items.at(-1)?.id ?? null,
    });

    expect(computeLaneAppendTarget(firstSource, {
      instanceId,
      groupId: secondGroup.id,
      polarity: "negative",
      runs: [],
    })).toEqual({
      instanceId,
      groupId: secondGroup.id,
      polarity: "negative",
      runId: null,
      afterItemId: null,
    });
  });

  test("reorders within a run and across groups with single-step undo, and tracks click-guard state", () => {
    const { document, instanceId, firstGroup, secondGroup, run } = fixtureTokenContext();
    const sourceItem = run.items[2]!;
    const targetAnchor = run.items[0]!;
    const source: ItemLocator = {
      instanceId,
      groupId: firstGroup.id,
      polarity: "positive",
      runId: run.id,
      itemId: sourceItem.id,
    };

    const dropTarget = computeRunDropTarget(
      source,
      { instanceId, groupId: firstGroup.id, polarity: "positive", run },
      targetAnchor.id,
      "before",
    );
    if (!dropTarget) throw new Error("Expected valid drop target");

    const frozen = freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() });
    const store = createDocumentStore(frozen, null, { workflowId: "test", nodeLocatorId: "p1" });
    const originalOrder = run.items.map((item) => item.raw);

    const moved = applyCommand(store.session.document, { type: "move-item", source, target: dropTarget }, { newId });
    if (!moved.ok) throw new Error(moved.reason.message);
    const reorderedGroup = effectiveContent(moved.change.document.blocks.find((b) => b.id === instanceId)!)
      .groups.find((g) => g.id === firstGroup.id)!;
    const reorderedRun = reorderedGroup.lanes.positive.runs.find((candidate): candidate is TokenRun => candidate.id === run.id);
    if (!reorderedRun) throw new Error("Expected reordered run");
    expect(reorderedRun.items[0]?.id).toBe(sourceItem.id);
    expect(reorderedRun.items[1]?.id).toBe(targetAnchor.id);

    const dispatchMove = store.dispatch({ type: "move-item", source, target: dropTarget });
    expect(dispatchMove.ok).toBe(true);
    expect(store.undo().ok).toBe(true);
    const revertedGroup = effectiveContent(store.session.document.blocks.find((b) => b.id === instanceId)!)
      .groups.find((g) => g.id === firstGroup.id)!;
    const revertedRun = revertedGroup.lanes.positive.runs.find((candidate): candidate is TokenRun => candidate.id === run.id);
    if (!revertedRun) throw new Error("Expected reverted run");
    expect(revertedRun.items.map((item) => item.raw)).toEqual(originalOrder);

    const groupMoveTarget = computeLaneAppendTarget(source, {
      instanceId,
      groupId: secondGroup.id,
      polarity: "positive",
      runs: secondGroup.lanes.positive.runs,
    });
    if (!groupMoveTarget) throw new Error("Expected cross-group target");
    const crossResult = store.dispatch({ type: "move-item", source, target: groupMoveTarget });
    expect(crossResult.ok).toBe(true);
    const updatedSecond = effectiveContent(store.session.document.blocks.find((b) => b.id === instanceId)!)
      .groups.find((g) => g.id === secondGroup.id)!.lanes.positive.runs
      .flatMap((entry) => entry.kind === "tokens" ? entry.items.map((i) => i.raw) : []);
    expect(updatedSecond).toContain(sourceItem.raw);

    startTokenDrag(source);
    expect(activeTokenDrag.value).toEqual(source);
    expect(wasRecentlyDragged()).toBe(true);
    setTokenDrop({ kind: "group", instanceId, groupId: secondGroup.id });
    expect(activeTokenDrop.value).toEqual({ kind: "group", instanceId, groupId: secondGroup.id });
    endTokenDrag();
    expect(activeTokenDrag.value).toBeNull();
    expect(activeTokenDrop.value).toBeNull();
    expect(wasRecentlyDragged()).toBe(true);
  });
});
