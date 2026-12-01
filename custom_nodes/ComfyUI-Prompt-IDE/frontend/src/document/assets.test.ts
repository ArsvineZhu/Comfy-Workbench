import { describe, expect, test } from "vitest";
import { compareAssetRevision, extractAsset, forkDocument } from "./assets";
import { applyCommand } from "./commands";
import { effectiveContent, newId, pair } from "./model";
import type { PromptDocument, PromptGroup } from "./types";

function makeBaseDoc(collidingGroupIds: boolean): PromptDocument {
  const g1Id = collidingGroupIds ? newId() : newId();
  const g2Id = collidingGroupIds ? g1Id : newId();
  const makeGroup = (groupId: string, text: string): PromptGroup => ({
    id: groupId,
    title: `组 ${text}`,
    scope: { key: "work", label: "作品" },
    categories: [],
    enabled: true,
    locked: false,
    before: pair(() => null),
    lanes: {
      positive: {
        enabled: true,
        separator: ", ",
        runs: [{
          kind: "tokens",
          id: newId(),
          before: null,
          prefix: "",
          suffix: "",
          separator: ", ",
          enabled: true,
          locked: false,
          origin: { kind: "manual" },
          items: [{
            id: newId(),
            before: null,
            raw: text,
            enabled: true,
            locked: false,
            interpretation: { kind: "opaque" },
            origin: { kind: "manual" },
            categories: [],
          }],
        }],
      },
      negative: { enabled: true, separator: ", ", runs: [] },
    },
  });

  return {
    kind: "prompt-ide.document",
    id: newId(),
    title: "基础作品",
    blockSeparator: pair(() => ", "),
    references: [],
    blocks: [
      {
        kind: "local",
        id: newId(),
        label: null,
        slot: null,
        before: pair(() => null),
        enabled: true,
        locked: false,
        content: {
          groupSeparator: pair(() => ", "),
          groups: [makeGroup(g1Id, "alpha")],
        },
      },
      {
        kind: "local",
        id: newId(),
        label: null,
        slot: null,
        before: pair(() => null),
        enabled: true,
        locked: false,
        content: {
          groupSeparator: pair(() => ", "),
          groups: [makeGroup(g2Id, "beta")],
        },
      },
    ],
  };
}

describe("assets", () => {
  test("extractAsset deduplicates colliding group ids across blocks", () => {
    const doc = makeBaseDoc(true);
    const [b1, b2] = doc.blocks;
    const g1 = effectiveContent(b1!).groups[0]!;
    const g2 = effectiveContent(b2!).groups[0]!;
    const asset = extractAsset(
      doc,
      [
        { instanceId: b1!.id, groupId: g1.id },
        { instanceId: b2!.id, groupId: g2.id },
      ],
      { assetId: newId(), title: "组合资产" },
    );
    expect(asset.content.groups).toHaveLength(2);
    expect(new Set(asset.content.groups.map((g) => g.id)).size).toBe(2);
    expect(g1.id).toBe(g2.id);
  });

  test("compareAssetRevision detects edits and forkDocument assigns new identity", () => {
    const doc = makeBaseDoc(false);
    const [b1, b2] = doc.blocks;
    const g1 = effectiveContent(b1!).groups[0]!;
    const asset = extractAsset(doc, [{ instanceId: b1!.id, groupId: g1.id }], { assetId: newId(), title: "角色" });
    const withAsset = applyCommand(
      doc,
      {
        type: "insert-block",
        afterInstanceId: b2!.id,
        payload: { kind: "asset", snapshot: { asset, revision: "rev-1" } },
      },
      { newId },
    );
    if (!withAsset.ok) throw new Error(withAsset.reason.message);
    const insertedBlock = withAsset.change.document.blocks.at(-1)!;
    if (insertedBlock.kind !== "asset") throw new Error("Expected asset block");

    const updatedAsset = structuredClone(asset);
    updatedAsset.content.groups[0]!.title = "上游重命名";
    const cmp = compareAssetRevision(withAsset.change.document, insertedBlock.id, {
      asset: updatedAsset,
      revision: "rev-2",
    });
    expect(cmp.differences.some((d) => d.path.endsWith("/title") && d.kind === "changed")).toBe(true);

    const docForkId = newId();
    const forked = forkDocument(withAsset.change.document, { documentId: docForkId, title: "副本" });
    expect(forked.id).toBe(docForkId);
    expect(forked.title).toBe("副本");
    expect(forked).not.toBe(withAsset.change.document);
  });
});
