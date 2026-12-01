import { afterEach, describe, expect, test } from "vitest";
import { applyCommand } from "../document/commands";
import { freezeDocument, importRawPrompt } from "../document/compile";
import { effectiveContent, newId, pair } from "../document/model";
import { createDocumentStore } from "../document/store";
import type { PromptDocument, TokenRun } from "../document/types";
import {
  axAccessMode,
  createAgentApi,
  setAgentMode,
  setAxAccessMode,
  setAxPolicy,
  type AgentBridgeHost,
  type WorkspaceTab,
} from "./agentBridge";
import {
  REDACTED_IMAGE_TOKEN,
  REDACTED_TOKEN,
  compileRedactionMatcher,
  redactDocumentClone,
} from "./redactionPolicy";

afterEach(() => {
  setAxPolicy({ patterns: [], redactModelTriggers: false });
  setAgentMode(false);
});

function createTestHost(initialPositive = "1girl, solo", initialNegative = "bad hands") {
  const document = importRawPrompt(
    { positive: initialPositive, negative: initialNegative, origin: pair(() => ({ kind: "manual" as const })) },
    { documentId: newId(), title: "AX 测试", newId },
  );
  const frozen = freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() });
  const store = createDocumentStore(frozen, null, { workflowId: "wf-1", nodeLocatorId: "1" });
  const firstBlock = document.blocks[0];
  if (!firstBlock || firstBlock.kind !== "local") throw new Error("Expected local block in test host");
  let tab: WorkspaceTab = "editor";
  let selectedGroupId: string | null = firstBlock.content.groups[0]?.id ?? null;
  const host: AgentBridgeHost = {
    getStore: () => store,
    getTab: () => tab,
    setTab: (next) => { tab = next; },
    getSide: () => "positive",
    getActiveBlockId: () => store.session.document.blocks[0]?.id ?? null,
    getActiveGroupId: () => selectedGroupId,
    selectGroup: (groupId) => { selectedGroupId = groupId; return true; },
    save: () => store.save(),
    getWorkflowTargets: () => [
      { key: "scene", role: "reference", label: "秘密参考图.png", expectedNodeType: "LoadImage", inputName: "image" },
      { key: "ckpt", role: "checkpoint", label: "基础模型", expectedNodeType: "CheckpointLoaderSimple", inputName: "ckpt_name" },
    ],
  };
  return { store, host };
}

function twoGroupHost() {
  const { store, host } = createTestHost();
  const baseBlock = store.session.document.blocks[0]!;
  const inserted = applyCommand(
    store.session.document,
    {
      type: "insert-block",
      afterInstanceId: baseBlock.id,
      payload: {
        kind: "local",
        label: "保密区",
        groups: [
          {
            title: "模型触发",
            scope: { key: "work", label: "作品" },
            categories: [{ key: "model-triggers", label: "模型触发" }],
            items: {
              positive: [
                { raw: "si_endfield", origin: { kind: "manual" } },
                { raw: "solo", origin: { kind: "manual" } },
              ],
              negative: [{ raw: "bad_secret", origin: { kind: "manual" } }],
            },
          },
          {
            title: "画风与画质",
            scope: { key: "work", label: "作品" },
            categories: [],
            items: {
              positive: [{ raw: "style_secret_v1", origin: { kind: "manual" } }],
              negative: [],
            },
          },
          {
            title: "构图与背景",
            scope: { key: "work", label: "作品" },
            categories: [],
            items: {
              positive: [{ raw: "wide shot", origin: { kind: "manual" } }],
              negative: [],
            },
          },
        ],
      },
    },
    { newId },
  );
  if (!inserted.ok) throw new Error(inserted.reason.message);
  const removed = applyCommand(
    inserted.change.document,
    { type: "remove", target: { kind: "block", instanceId: baseBlock.id } },
    { newId },
  );
  if (!removed.ok) throw new Error(removed.reason.message);
  store.restoreSnapshot(freezeDocument(removed.change.document, { freezeId: newId(), createdAt: new Date().toISOString() }));
  const block = store.session.document.blocks[0]!;
  const [g1, g2, g3] = effectiveContent(block).groups;
  return { store, host, block, g1: g1!, g2: g2!, g3: g3! };
}

describe("agentBridge", () => {
  test("reads structured state, exports/imports YAML, and supports undo", () => {
    setAgentMode(true);
    setAxPolicy({ patterns: [], redactModelTriggers: false });
    const { store, host } = createTestHost();
    const api = createAgentApi(() => host);

    expect(api.describe().capabilities).toContain("importYaml");
    const state = api.getState();
    expect(state?.title).toBe("AX 测试");
    expect(state?.positive).toBe("1girl, solo");
    expect(state?.groups).toHaveLength(1);
    expect(state?.imageAccess).toBe(false);
    expect(state?.workflowTargets.find((t) => t.key === "scene")?.label).toBe(REDACTED_IMAGE_TOKEN);

    const yaml = api.exportYaml();
    expect(yaml).toContain("title: AX 测试");
    expect(yaml).toContain("1girl, solo");

    const imported = api.importYaml(`
title: ignored
groups:
  - name: 构图
    positive: cowboy shot, looking at viewer
    negative: cropped
`, "replace");
    expect(imported).toMatchObject({ ok: true });
    expect(store.session.frozen.positive).toBe("cowboy shot, looking at viewer");
    expect(store.session.frozen.negative).toBe("cropped");
    expect(store.session.document.title).toBe("AX 测试");

    expect(api.undo()).toEqual({ ok: true, changed: true });
    expect(store.session.frozen.positive).toBe("1girl, solo");

    expect(api.setAgentMode(true)).toBe(true);
    expect(api.getState()?.agentMode).toBe(true);
    expect(axAccessMode.value).toBe("restricted");
  });

  test("redacts explicit and pattern-matched tags, blocks external mutation, and permits clean edits", () => {
    setAgentMode(true);
    setAxPolicy({ patterns: ["bad_secret", "/style_.*/i"], redactModelTriggers: false });

    const { store, host, block, g1, g2, g3 } = twoGroupHost();
    const posRun = g1.lanes.positive.runs[0] as TokenRun;
    const secretItem = posRun.items[0]!;
    const openItem = posRun.items[1]!;
    const api = createAgentApi(() => host);

    expect(store.dispatch({
      type: "set-locked",
      target: { kind: "item", instanceId: block.id, groupId: g1.id, polarity: "positive", runId: posRun.id, itemId: secretItem.id },
      locked: true,
    }).ok).toBe(true);
    expect(store.dispatch({
      type: "set-redacted",
      target: { kind: "item", instanceId: block.id, groupId: g1.id, polarity: "positive", runId: posRun.id, itemId: secretItem.id },
      redacted: true,
    }).ok).toBe(true);

    expect(api.undo()).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect((effectiveContent(store.session.document.blocks[0]!).groups[0]!.lanes.positive.runs[0] as TokenRun).items[0]!.redacted).toBe(true);

    expect(store.dispatch({
      type: "insert-items",
      target: { instanceId: block.id, groupId: g1.id, polarity: "positive", runId: posRun.id, afterItemId: openItem.id },
      items: [{ raw: "style_secret_v1" }],
    }).ok).toBe(true);
    const restrictedState = api.getState()!;
    expect(restrictedState.accessMode).toBe("restricted");
    expect(restrictedState.positive).not.toContain("si_endfield");
    expect(restrictedState.positive).not.toContain("style_secret_v1");
    expect(restrictedState.positive).toContain(REDACTED_TOKEN);
    expect(restrictedState.positive).toContain("solo");
    expect(restrictedState.positive).toContain("wide shot");
    expect(restrictedState.negative).toBe(REDACTED_TOKEN);
    expect(restrictedState.diagnostics.some((d) => d.code === "DUPLICATE_TEXT" && d.message === `重复描述：${REDACTED_TOKEN}`)).toBe(true);
    expect(JSON.stringify(restrictedState.diagnostics)).not.toContain("style_secret_v1");

    const g1Summary = restrictedState.groups[0]!;
    expect(g1Summary.redacted).toBe(true);
    expect(g1Summary.redactedItemCount).toBe(3);
    expect(g1Summary.items.positive[0]?.raw).toBe(REDACTED_TOKEN);
    expect(g1Summary.items.positive[1]?.raw).toBe("solo");
    expect(g1Summary.approxPositiveTokens).toBeGreaterThanOrEqual(2);

    const redactedYaml = api.exportYaml()!;
    expect(redactedYaml).not.toContain("si_endfield");
    expect(redactedYaml).not.toContain("bad_secret");
    expect(redactedYaml).not.toContain("style_secret_v1");
    expect(redactedYaml).toContain(REDACTED_TOKEN);

    const itemLocator = {
      kind: "item" as const,
      instanceId: block.id,
      groupId: g1.id,
      polarity: "positive" as const,
      runId: posRun.id,
      itemId: secretItem.id,
    };
    expect(api.dispatch({ type: "edit-raw", target: itemLocator, raw: "hacked" })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect(api.dispatch({ type: "set-redacted", target: itemLocator, redacted: false })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect(api.dispatch({ type: "remove", target: { kind: "group", instanceId: block.id, groupId: g1.id } })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect(api.dispatch({ type: "move-group", target: { instanceId: block.id, groupId: g2.id }, afterGroupId: null })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect(api.dispatch({ type: "replace-entire-prompt", positive: "clean", negative: "" })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect(api.importYaml("title: overwrite\ngroups:\n  - name: x\n    positive: clean\n", "replace")).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    expect(api.dispatch({
      type: "edit-raw",
      target: {
        kind: "item",
        instanceId: block.id,
        groupId: g1.id,
        polarity: "positive",
        runId: posRun.id,
        itemId: openItem.id,
      },
      raw: "1boy",
    }).ok).toBe(true);
    expect(api.dispatch({
      type: "move-group",
      target: { instanceId: block.id, groupId: g3.id },
      afterGroupId: null,
    }).ok).toBe(true);
    expect(store.session.frozen.positive.startsWith("wide shot")).toBe(true);
    expect(store.session.frozen.positive).toContain("si_endfield");
    expect(store.session.frozen.positive).toContain("1boy");

    expect(api.undo()).toEqual({ ok: true, changed: true });
    expect(store.session.frozen.positive.startsWith("wide shot")).toBe(false);
    expect(api.redo()).toEqual({ ok: true, changed: true });
    expect(store.session.frozen.positive.startsWith("wide shot")).toBe(true);
  });

  test("protects pattern-matched group notes, trigger groups, and unlocks on full-access", () => {
    setAgentMode(true);
    setAxPolicy({ patterns: ["bad_secret"], redactModelTriggers: false });

    const { store, host, block, g1, g2, g3 } = twoGroupHost();
    const api = createAgentApi(() => host);

    expect(store.dispatch({
      type: "set-metadata",
      target: { kind: "group", instanceId: block.id, groupId: g3.id },
      title: g3.title,
      scope: g3.scope,
      categories: g3.categories,
      note: "note contains bad_secret",
    }).ok).toBe(true);
    expect(api.dispatch({
      type: "set-metadata",
      target: { kind: "group", instanceId: block.id, groupId: g3.id },
      title: "修改备注",
      scope: g3.scope,
      categories: g3.categories,
      note: "clean note",
    })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    const insertedTrigger = store.dispatch({
      type: "insert-group",
      instanceId: block.id,
      afterGroupId: g2.id,
      group: {
        title: "模型触发",
        scope: { key: "work", label: "作品" },
        categories: [{ key: "model-triggers", label: "模型触发" }],
        items: { positive: [], negative: [] },
      },
    });
    expect(insertedTrigger.ok).toBe(true);
    if (!insertedTrigger.ok || insertedTrigger.change.focus?.kind !== "group") {
      throw new Error("Expected group focus for empty trigger group");
    }
    const emptyTriggerGroupId = insertedTrigger.change.focus.groupId;

    setAxPolicy({ patterns: [], redactModelTriggers: true });
    const triggerRedacted = api.getState()!;
    expect(triggerRedacted.positive).not.toContain("si_endfield");
    expect(triggerRedacted.positive).not.toContain("solo");
    expect(api.dispatch({
      type: "set-metadata",
      target: { kind: "group", instanceId: block.id, groupId: emptyTriggerGroupId },
      title: "普通分组",
      scope: { key: "work", label: "作品" },
      categories: [],
    })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
    expect(g1.id).toBeTruthy();

    setAxAccessMode("full-access");
    const fullState = api.getState()!;
    expect(fullState.accessMode).toBe("full-access");
    expect(fullState.imageAccess).toBe(true);
    expect(fullState.positive).toContain("si_endfield");
    expect(fullState.workflowTargets.find((t) => t.key === "scene")?.label).toBe("秘密参考图.png");
  });

  test("redacts AssetBlock working copy, pinned asset content, and image references", () => {
    const doc: PromptDocument = {
      kind: "prompt-ide.document",
      id: "doc-asset",
      title: "资产保护",
      blockSeparator: pair(() => "\n"),
      references: [{ kind: "image", provider: "majoor", id: "doc-img", name: "secret.png", fileName: "secret.png" }],
      blocks: [
        {
          kind: "asset",
          id: "asset-block-1",
          label: null,
          slot: null,
          before: pair(() => null),
          enabled: true,
          locked: false,
          pinned: {
            revision: "rev-1",
            asset: {
              kind: "prompt-ide.asset",
              id: "asset-1",
              title: "秘密角色",
              description: "",
              tags: [],
              references: [{ kind: "image", provider: "majoor", id: "pin-img", name: "pin.png", fileName: "pin.png" }],
              content: {
                groupSeparator: pair(() => "\n"),
                groups: [{
                  id: "ag-pin",
                  title: "角色",
                  scope: { key: "character", label: "角色" },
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
                        id: "r-pin",
                        before: null,
                        prefix: "",
                        suffix: "",
                        separator: ", ",
                        enabled: true,
                        locked: false,
                        redacted: true,
                        origin: { kind: "manual" },
                        items: [{
                          id: "i-pin",
                          before: null,
                          raw: "secret_pin_tag",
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
                }],
              },
            },
          },
          working: {
            groupSeparator: pair(() => "\n"),
            groups: [{
              id: "ag-work",
              title: "角色",
              scope: { key: "character", label: "角色" },
              categories: [],
              enabled: true,
              locked: false,
              before: pair(() => null),
              lanes: {
                positive: {
                  enabled: true,
                  separator: ", ",
                  runs: [{
                    kind: "opaque",
                    id: "r-work",
                    before: null,
                    enabled: true,
                    locked: false,
                    origin: { kind: "manual" },
                    raw: "open_tag, secret_work_tag",
                  }],
                },
                negative: { enabled: true, separator: ", ", runs: [] },
              },
            }],
          },
        },
      ],
    };

    const matcher = compileRedactionMatcher({ patterns: ["secret_work_tag"], redactModelTriggers: false });
    const clone = redactDocumentClone(doc, matcher);
    expect(clone.references[0]).toMatchObject({ id: REDACTED_IMAGE_TOKEN, name: REDACTED_IMAGE_TOKEN, fileName: REDACTED_IMAGE_TOKEN });
    const clonedBlock = clone.blocks[0]!;
    if (clonedBlock.kind !== "asset") throw new Error("Expected asset block");
    expect(clonedBlock.pinned.asset.references[0]).toMatchObject({ id: REDACTED_IMAGE_TOKEN, name: REDACTED_IMAGE_TOKEN });
    expect((clonedBlock.pinned.asset.content.groups[0]!.lanes.positive.runs[0] as TokenRun).items[0]!.raw).toBe(REDACTED_TOKEN);
    expect(clonedBlock.working?.groups[0]!.lanes.positive.runs[0]).toMatchObject({ kind: "opaque", raw: `open_tag, ${REDACTED_TOKEN}` });
  });
});
