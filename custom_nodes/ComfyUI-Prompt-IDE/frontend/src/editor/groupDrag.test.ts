import { afterEach, describe, expect, test, vi } from "vitest";
import { applyCommand } from "../document/commands";
import { compileDocument, freezeDocument, importRawPrompt } from "../document/compile";
import { effectiveContent, newId } from "../document/model";
import { createDocumentStore } from "../document/store";
import type { AssetSnapshot, GroupLocator, PromptDocument } from "../document/types";
import {
  activeGroupDrag,
  activeGroupDrop,
  computeAdjacentGroupMove,
  computeGroupDropCommand,
  endGroupDrag,
  setGroupDrop,
  startGroupDrag,
  wasGroupRecentlyDragged,
} from "./groupDrag";

function fixtureTwoBlockContext() {
  const base = importRawPrompt(
    { positive: "", negative: "", origin: { positive: { kind: "manual" }, negative: { kind: "manual" } } },
    { documentId: newId(), title: "分组拖拽测试", newId },
  );
  const firstInsert = applyCommand(
    base,
    {
      type: "insert-block",
      afterInstanceId: base.blocks[0]?.id ?? null,
      payload: {
        kind: "local",
        label: "区一",
        groups: [
          {
            title: "主体",
            scope: { key: "work", label: "作品" },
            categories: [],
            items: { positive: [{ raw: "1girl", origin: { kind: "manual" } }], negative: [] },
          },
          {
            title: "画风",
            scope: { key: "work", label: "作品" },
            categories: [],
            items: { positive: [{ raw: "anime coloring", origin: { kind: "manual" } }], negative: [] },
          },
          {
            title: "服装",
            scope: { key: "work", label: "作品" },
            categories: [],
            items: { positive: [{ raw: "white dress", origin: { kind: "manual" } }], negative: [] },
          },
        ],
      },
    },
    { newId },
  );
  if (!firstInsert.ok) throw new Error(firstInsert.reason.message);

  const withoutEmpty = applyCommand(
    firstInsert.change.document,
    { type: "remove", target: { kind: "block", instanceId: base.blocks[0]!.id } },
    { newId },
  );
  if (!withoutEmpty.ok) throw new Error(withoutEmpty.reason.message);

  const secondInsert = applyCommand(
    withoutEmpty.change.document,
    {
      type: "insert-block",
      afterInstanceId: withoutEmpty.change.document.blocks[0]!.id,
      payload: {
        kind: "local",
        label: "区二",
        groups: [
          {
            title: "光影",
            scope: { key: "work", label: "作品" },
            categories: [],
            items: { positive: [{ raw: "warm lighting", origin: { kind: "manual" } }], negative: [] },
          },
        ],
      },
    },
    { newId },
  );
  if (!secondInsert.ok) throw new Error(secondInsert.reason.message);

  const document = secondInsert.change.document;
  const block1 = document.blocks[0]!;
  const block2 = document.blocks[1]!;
  const [g1, g2, g3] = effectiveContent(block1).groups;
  const [g4] = effectiveContent(block2).groups;
  return { document, block1, block2, g1: g1!, g2: g2!, g3: g3!, g4: g4! };
}

function withAssetBlock(document: PromptDocument, lockedGroup = true) {
  const snapshot: AssetSnapshot = {
    revision: "rev-1",
    asset: {
      kind: "prompt-ide.asset",
      id: newId(),
      title: "资产预设",
      description: "",
      tags: [],
      content: {
        groupSeparator: { positive: "\n", negative: "\n" },
        groups: [
          {
            id: newId(),
            title: "资产分组",
            scope: { key: "work", label: "作品" },
            categories: [],
            enabled: true,
            locked: lockedGroup,
            before: { positive: null, negative: null },
            lanes: {
              positive: { enabled: true, separator: ", ", runs: [] },
              negative: { enabled: true, separator: ", ", runs: [] },
            },
          },
        ],
      },
      references: [],
    },
  };
  const added = applyCommand(
    document,
    { type: "insert-block", afterInstanceId: document.blocks.at(-1)?.id ?? null, payload: { kind: "asset", snapshot } },
    { newId },
  );
  if (!added.ok) throw new Error(added.reason.message);
  return added.change.document;
}

describe("group drag helpers and move-group semantics", () => {
  test("computes same-block drop commands, suppresses no-ops, and respects locked blocks", () => {
    const { document, block1, g1, g2, g3 } = fixtureTwoBlockContext();
    const source: GroupLocator = { instanceId: block1.id, groupId: g2.id };

    expect(computeGroupDropCommand(document.blocks, source, { instanceId: block1.id, groupId: g2.id, placement: "before" })).toBeNull();
    expect(computeGroupDropCommand(document.blocks, source, { instanceId: block1.id, groupId: g2.id, placement: "after" })).toBeNull();
    expect(computeGroupDropCommand(document.blocks, source, { instanceId: block1.id, groupId: g1.id, placement: "after" })).toBeNull();
    expect(computeGroupDropCommand(document.blocks, source, { instanceId: block1.id, groupId: g3.id, placement: "before" })).toBeNull();

    expect(computeGroupDropCommand(document.blocks, source, { instanceId: block1.id, groupId: g1.id, placement: "before" })).toEqual({
      type: "move-group",
      target: source,
      afterGroupId: null,
    });
    expect(computeGroupDropCommand(document.blocks, source, { instanceId: block1.id, groupId: g3.id, placement: "after" })).toEqual({
      type: "move-group",
      target: source,
      afterGroupId: g3.id,
    });

    const lockedBlockDoc = applyCommand(
      document,
      { type: "set-locked", target: { kind: "block", instanceId: block1.id }, locked: true },
      { newId },
    );
    if (!lockedBlockDoc.ok) throw new Error(lockedBlockDoc.reason.message);
    expect(
      computeGroupDropCommand(lockedBlockDoc.change.document.blocks, source, { instanceId: block1.id, groupId: g1.id, placement: "before" }),
    ).toBeNull();
  });

  test("allows reordering locked groups inside unlocked block and supports single-step undo", () => {
    const { document, block1, g1, g3 } = fixtureTwoBlockContext();
    const locked = applyCommand(
      document,
      { type: "set-locked", target: { kind: "group", instanceId: block1.id, groupId: g3.id }, locked: true },
      { newId },
    );
    if (!locked.ok) throw new Error(locked.reason.message);

    const freeze = freezeDocument(locked.change.document, { freezeId: newId(), createdAt: new Date().toISOString() });
    const store = createDocumentStore(freeze, null, { workflowId: "w", nodeLocatorId: "97" });
    const moveCmd = computeGroupDropCommand(
      store.session.document.blocks,
      { instanceId: block1.id, groupId: g3.id },
      { instanceId: block1.id, groupId: g1.id, placement: "before" },
    );
    expect(moveCmd).toEqual({
      type: "move-group",
      target: { instanceId: block1.id, groupId: g3.id },
      afterGroupId: null,
    });

    const res = store.dispatch(moveCmd!);
    expect(res.ok).toBe(true);
    const updatedGroups = effectiveContent(store.session.document.blocks[0]!).groups;
    expect(updatedGroups.map((g) => g.title)).toEqual(["服装", "主体", "画风"]);
    expect(updatedGroups[0]?.locked).toBe(true);
    expect(store.session.frozen.positive).toBe("white dress\n1girl\nanime coloring\nwarm lighting");

    expect(store.undo()).toEqual({ ok: true, changed: true });
    expect(effectiveContent(store.session.document.blocks[0]!).groups.map((g) => g.title)).toEqual(["主体", "画风", "服装"]);
    expect(effectiveContent(store.session.document.blocks[0]!).groups[2]?.locked).toBe(true);
  });

  test("supports cross-block group movement, removes empty local block, and guards asset locks", () => {
    const { document, block1, block2, g1, g3, g4 } = fixtureTwoBlockContext();

    // Adjacent move across block1 -> block2 boundary
    const stepRight = computeAdjacentGroupMove(document.blocks, { instanceId: block1.id, groupId: g3.id }, 1);
    expect(stepRight).toEqual({
      type: "move-group",
      target: { instanceId: block1.id, groupId: g3.id },
      afterGroupId: null,
      destinationInstanceId: block2.id,
    });

    const stepLeft = computeAdjacentGroupMove(document.blocks, { instanceId: block2.id, groupId: g4.id }, -1);
    expect(stepLeft).toEqual({
      type: "move-group",
      target: { instanceId: block2.id, groupId: g4.id },
      afterGroupId: g3.id,
      destinationInstanceId: block1.id,
    });

    // Executing stepLeft empties block2 (local) so block2 is pruned cleanly; undo restores both blocks.
    const freeze = freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() });
    const store = createDocumentStore(freeze, null, { workflowId: "w", nodeLocatorId: "97" });
    const moved = store.dispatch(stepLeft!);
    expect(moved.ok).toBe(true);
    expect(store.session.document.blocks).toHaveLength(1);
    expect(effectiveContent(store.session.document.blocks[0]!).groups.map((g) => g.id)).toEqual([
      g1.id,
      effectiveContent(document.blocks[0]!).groups[1]!.id,
      g3.id,
      g4.id,
    ]);
    expect(compileDocument(store.session.document).positive).toBe("1girl\nanime coloring\nwhite dress\nwarm lighting");

    expect(store.undo()).toEqual({ ok: true, changed: true });
    expect(store.session.document.blocks).toHaveLength(2);

    // Asset block with locked group rejects cross-block move both in helper and in applyCommand.
    const assetDoc = withAssetBlock(document, true);
    const assetBlock = assetDoc.blocks.at(-1)!;
    const assetGroup = effectiveContent(assetBlock).groups[0]!;
    expect(
      computeGroupDropCommand(
        assetDoc.blocks,
        { instanceId: assetBlock.id, groupId: assetGroup.id },
        { instanceId: block1.id, groupId: g1.id, placement: "before" },
      ),
    ).toBeNull();
    const rejected = applyCommand(
      assetDoc,
      {
        type: "move-group",
        target: { instanceId: assetBlock.id, groupId: assetGroup.id },
        afterGroupId: g3.id,
        destinationInstanceId: block1.id,
      },
      { newId },
    );
    expect(rejected).toMatchObject({ ok: false, reason: { code: "LOCKED_TARGET" } });

    // Moving inside a locked block still fails with LOCKED_TARGET.
    const lockedBlockDoc = applyCommand(
      document,
      { type: "set-locked", target: { kind: "block", instanceId: block1.id }, locked: true },
      { newId },
    );
    if (!lockedBlockDoc.ok) throw new Error(lockedBlockDoc.reason.message);
    const rejectedLockedBlock = applyCommand(
      lockedBlockDoc.change.document,
      { type: "move-group", target: { instanceId: block1.id, groupId: g3.id }, afterGroupId: null },
      { newId },
    );
    expect(rejectedLockedBlock).toMatchObject({ ok: false, reason: { code: "LOCKED_TARGET" } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("tracks active group drag state and recent-drag click guard", () => {
    vi.useFakeTimers();
    const source: GroupLocator = { instanceId: "b1", groupId: "g1" };
    startGroupDrag(source);
    expect(activeGroupDrag.value).toEqual(source);
    expect(wasGroupRecentlyDragged()).toBe(true);
    setGroupDrop({ instanceId: "b1", groupId: "g2", placement: "after" });
    expect(activeGroupDrop.value).toEqual({ instanceId: "b1", groupId: "g2", placement: "after" });
    endGroupDrag();
    expect(activeGroupDrag.value).toBeNull();
    expect(activeGroupDrop.value).toBeNull();
    expect(wasGroupRecentlyDragged()).toBe(true);
    vi.advanceTimersByTime(140);
    expect(wasGroupRecentlyDragged()).toBe(false);
  });
});
