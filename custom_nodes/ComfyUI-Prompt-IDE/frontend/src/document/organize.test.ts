import { expect, test } from "vitest";
import v4 from "../../../fixtures/v4-workflow.json";
import { freezeDocument, importRawPrompt } from "./compile";
import { effectiveContent, newId, pair, polarities } from "./model";
import { promptGroupCatalog, resolveGroupGuide } from "./groupCatalog";
import { applyPromptOrganization, preparePromptOrganization } from "./organize";
import { previewPartition } from "./raw";
import { createDocumentStore } from "./store";
import type { DocumentStore, Polarity, PromptItem, RunLocator } from "./types";

const seed = pair(side => {
  const node = v4.nodes.find(node => node.id === (side === "positive" ? 29 : 30));
  const text = node?.widgets_values?.[0];
  if (typeof text !== "string") throw new Error("Expected the original CLIP prompt fixture");
  return text;
});
const binding = { workflowId: "e4f05503-254d-440f-af31-13e24da53edb", nodeLocatorId: "97" };

function open(positive = seed.positive, negative = seed.negative) {
  const document = importRawPrompt({ positive, negative, origin: pair(field => ({
    kind: "import", source: "workflow", workflowId: binding.workflowId, nodeId: binding.nodeLocatorId, field,
  })) }, { documentId: newId(), title: "我的人像", newId });
  return createDocumentStore(freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() }), null, binding);
}

function lane(store: DocumentStore, polarity: Polarity) {
  const [block] = store.session.document.blocks;
  if (!block) throw new Error("Expected block");
  const [group] = effectiveContent(block).groups;
  if (!group) throw new Error("Expected group");
  const [run] = group.lanes[polarity].runs;
  if (!run) throw new Error("Expected run");
  return { run, target: { instanceId: block.id, groupId: group.id, polarity, runId: run.id } satisfies RunLocator };
}

function split(store: DocumentStore) {
  for (const side of polarities) {
    const { run, target } = lane(store, side);
    if (run.kind !== "opaque") throw new Error("Expected original raw lane");
    const proposal = previewPartition(run.raw, { separators: [",", ";", "newline"] });
    if (proposal.kind !== "partition") throw new Error(proposal.reason);
    expect(store.dispatch({ type: "split-raw-run", target, partition: proposal.partition }).ok).toBe(true);
  }
}

function editItem(store: DocumentStore, index: number, raw: string): PromptItem {
  const { run, target } = lane(store, "positive");
  if (run.kind !== "tokens") throw new Error("Expected token lane");
  const current = run.items[index];
  if (!current) throw new Error(`Expected token item at index ${index}`);
  const { id: itemId } = current;
  expect(store.dispatch({ type: "edit-raw", target: { kind: "item", ...target, itemId }, raw }).ok).toBe(true);
  const updated = lane(store, "positive").run;
  if (updated.kind !== "tokens") throw new Error("Expected edited token lane");
  const nextItem = updated.items[index];
  if (!nextItem) throw new Error(`Expected edited token item at index ${index}`);
  return nextItem;
}

test("organizes authored raw lanes in one reversible edit with the same text and work identity", async () => {
  const store = open();
  const before = store.session.frozen;
  const plan = await preparePromptOrganization(store, "portrait");
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.groupTitles).toEqual([
    "模型触发", "画质与色调", "人物锚定", "服装与配饰", "构图与背景", "光影设定", "媒介限制", "姿态与角色限制", "线条与材质",
  ]);
  expect(plan.plan.snapshot).toMatchObject(seed);
  expect(applyPromptOrganization(store, plan.plan)).toMatchObject({ ok: true, change: { changed: true } });
  const arranged = store.session.frozen;
  expect(arranged).toMatchObject({ ...seed, document: { id: before.document.id, title: before.document.title } });
  const arrangedBlock = arranged.document.blocks[0];
  if (!arrangedBlock) throw new Error("Expected arranged block");
  const groups = effectiveContent(arrangedBlock).groups;
  expect(groups.find(group => group.title === "人物锚定")?.lanes.negative.runs).toHaveLength(1);
  expect(groups.find(group => group.title === "光影设定")?.lanes.negative.runs).toHaveLength(1);
  expect(store.session.past).toHaveLength(1);
  expect(store.undo()).toEqual({ ok: true, changed: true });
  expect(store.session.frozen).toBe(before);
  expect(store.redo()).toEqual({ ok: true, changed: true });
  expect(store.session.frozen).toBe(arranged);
});

test("preserves the current weighted style variant and all existing split items", async () => {
  const store = open();
  split(store);
  const weighted = editItem(store, 1, "(cunnystyle:1.2)");
  const before = store.session.frozen;
  const ids = new Set(polarities.flatMap(side => {
    const { run } = lane(store, side);
    if (run.kind !== "tokens") throw new Error("Expected token lane");
    return run.items.map(item => item.id);
  }));
  const plan = await preparePromptOrganization(store, "portrait");
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.snapshot).toMatchObject({ positive: before.positive, negative: before.negative });
  const planBlock = plan.plan.snapshot.document.blocks[0];
  if (!planBlock) throw new Error("Expected plan block");
  const groups = effectiveContent(planBlock).groups;
  const items = groups.flatMap(group => polarities.flatMap(side => group.lanes[side].runs.flatMap(run =>
    run.kind === "tokens" ? run.items : [])));
  expect(new Set(items.map(item => item.id))).toEqual(ids);
  expect(items.find(item => item.id === weighted.id)).toEqual(weighted);
  expect(applyPromptOrganization(store, plan.plan).ok).toBe(true);
  expect(store.undo()).toEqual({ ok: true, changed: true });
  expect(store.session.frozen).toBe(before);

  const opaque = open(before.positive, before.negative);
  const rawPlan = await preparePromptOrganization(opaque, "portrait");
  if (!rawPlan.ok) throw new Error(rawPlan.message);
  expect(rawPlan.plan.snapshot).toMatchObject({ positive: before.positive, negative: before.negative });
});

test("uses surviving imported section boundaries after a local edit, and declines a missing boundary", async () => {
  const store = open();
  split(store);
  editItem(store, 10, "solo focus");
  const plan = await preparePromptOrganization(store, "portrait");
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.snapshot.positive).toBe(store.session.frozen.positive);

  editItem(store, 9, "two figures");
  expect(await preparePromptOrganization(store, "portrait")).toMatchObject({ ok: false });
  expect(applyPromptOrganization(store, plan.plan)).toMatchObject({ ok: false, reason: { code: "INVALID_DOCUMENT" } });
});

test("appends empty groups while leaving protected sources intact", async () => {
  const presetTitles = promptGroupCatalog.map((preset) => preset.title);
  const store = open();
  const [block] = store.session.document.blocks;
  if (!block) throw new Error("Expected initial block");
  expect(store.dispatch({ type: "set-locked", target: { kind: "block", instanceId: block.id }, locked: true }).ok).toBe(true);
  expect(await preparePromptOrganization(store, "portrait")).toMatchObject({ ok: false });
  const before = store.session.frozen;
  const plan = await preparePromptOrganization(store, "empty");
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.groupTitles).toEqual(presetTitles);
  expect(applyPromptOrganization(store, plan.plan).ok).toBe(true);
  expect(store.session.document.blocks[0]).toEqual(before.document.blocks[0]);
  expect(store.session.frozen).toMatchObject(seed);
  expect(await preparePromptOrganization(store, "empty")).toMatchObject({ ok: false });
});

test("appends empty preset groups into an unlocked local block and resolves placement guides", async () => {
  const presetTitles = promptGroupCatalog.map((preset) => preset.title);
  const unlockedStore = open("", "");
  const plan = await preparePromptOrganization(unlockedStore, "empty");
  if (!plan.ok) throw new Error(plan.message);
  expect(plan.plan.groupTitles).toEqual(presetTitles);
  expect(applyPromptOrganization(unlockedStore, plan.plan).ok).toBe(true);
  expect(unlockedStore.session.document.blocks).toHaveLength(1);
  const blockGroups = effectiveContent(unlockedStore.session.document.blocks[0]!).groups;
  expect(blockGroups.map(group => group.title)).toEqual(["导入文本", ...presetTitles]);

  for (const preset of promptGroupCatalog) {
    expect(resolveGroupGuide({ title: preset.title, categories: [] })).toEqual(preset);
  }
  expect(resolveGroupGuide({ title: "构图与背景", categories: [{ key: "composition", label: "构图与背景" }] })?.summary).toContain("景别");
  expect(resolveGroupGuide({ title: "光影设定", categories: [] })?.positiveHint).toContain("sunlight");
  expect(resolveGroupGuide({ title: "自定义分组", categories: [{ key: "appearance", label: "外貌" }] })?.key).toBe("appearance");
});
