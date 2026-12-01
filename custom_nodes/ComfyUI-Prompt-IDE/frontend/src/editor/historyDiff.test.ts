import { describe, expect, test } from "vitest";
import { applyCommand } from "../document/commands";
import { freezeDocument, importRawPrompt } from "../document/compile";
import { effectiveContent, newId, pair } from "../document/model";
import { previewPartition } from "../document/raw";
import type { TokenRun } from "../document/types";
import { diffFrozenPrompts } from "./historyDiff";

function buildFreezeWithTokens(positive: string, negative: string) {
  let doc = importRawPrompt(
    { positive, negative, origin: pair(() => ({ kind: "manual" as const })) },
    { documentId: newId(), title: "Diff Test", newId },
  );
  const block = doc.blocks[0]!;
  const group = effectiveContent(block).groups[0]!;
  for (const side of ["positive", "negative"] as const) {
    const run = group.lanes[side].runs[0]!;
    if (run.kind !== "opaque") continue;
    const split = previewPartition(run.raw, { separators: [","] });
    if (split.kind !== "partition") throw new Error("Expected partition");
    const res = applyCommand(
      doc,
      { type: "split-raw-run", target: { instanceId: block.id, groupId: group.id, polarity: side, runId: run.id }, partition: split.partition },
      { newId },
    );
    if (!res.ok) throw new Error(res.reason.message);
    doc = res.change.document;
  }
  return freezeDocument(doc, { freezeId: newId(), createdAt: "2026-12-01T00:00:00Z" });
}

describe("historyDiff", () => {
  test("returns empty diffs when prior snapshot is missing or identical", () => {
    const current = buildFreezeWithTokens("1girl, solo", "bad hands, lowres");
    expect(diffFrozenPrompts(null, current)).toEqual([
      { side: "positive", label: "正面", added: [], removed: [] },
      { side: "negative", label: "负面", added: [], removed: [] },
    ]);
    expect(diffFrozenPrompts(current, current)).toEqual([
      { side: "positive", label: "正面", added: [], removed: [] },
      { side: "negative", label: "负面", added: [], removed: [] },
    ]);
  });

  test("tracks added and removed fragments across edit steps", () => {
    const before = buildFreezeWithTokens("1girl, solo", "lowres, bad hands");
    const group = effectiveContent(before.document.blocks[0]!).groups[0]!;
    const posRun = group.lanes.positive.runs[0] as TokenRun;
    const negRun = group.lanes.negative.runs[0] as TokenRun;

    const step1 = applyCommand(
      before.document,
      {
        type: "edit-raw",
        target: {
          kind: "item",
          instanceId: before.document.blocks[0]!.id,
          groupId: group.id,
          polarity: "positive",
          runId: posRun.id,
          itemId: posRun.items[1]!.id,
        },
        raw: "smile",
      },
      { newId },
    );
    if (!step1.ok) throw new Error(step1.reason.message);

    const step2 = applyCommand(
      step1.change.document,
      {
        type: "remove",
        target: {
          kind: "item",
          instanceId: before.document.blocks[0]!.id,
          groupId: group.id,
          polarity: "negative",
          runId: negRun.id,
          itemId: negRun.items[0]!.id,
        },
      },
      { newId },
    );
    if (!step2.ok) throw new Error(step2.reason.message);

    const after = freezeDocument(step2.change.document, { freezeId: newId(), createdAt: "2026-12-01T00:01:00Z" });
    const [posDiff, negDiff] = diffFrozenPrompts(before, after);
    expect(posDiff?.added.map((entry) => entry.text)).toEqual(["smile"]);
    expect(posDiff?.removed.map((entry) => entry.text)).toEqual(["solo"]);
    expect(negDiff?.added).toEqual([]);
    expect(negDiff?.removed.map((entry) => entry.text)).toEqual(["lowres"]);
  });
});
