import { describe, expect, test } from "vitest";
import { freezeDocument, importRawPrompt } from "../document/compile";
import { newId, pair } from "../document/model";
import { createDocumentStore } from "../document/store";
import { createAgentApi, setAgentMode, type AgentBridgeHost, type WorkspaceTab } from "./agentBridge";

function createTestHost() {
  const document = importRawPrompt(
    { positive: "1girl, solo", negative: "bad hands", origin: pair(() => ({ kind: "manual" as const })) },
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
    getActiveBlockId: () => firstBlock.id,
    getActiveGroupId: () => selectedGroupId,
    selectGroup: (groupId) => { selectedGroupId = groupId; return true; },
    save: () => store.save(),
  };
  return { store, host };
}

describe("agentBridge", () => {
  test("reads structured state, exports/imports YAML, and supports undo", () => {
    const { store, host } = createTestHost();
    const api = createAgentApi(() => host);

    expect(api.describe().capabilities).toContain("importYaml");
    const state = api.getState();
    expect(state?.title).toBe("AX 测试");
    expect(state?.positive).toBe("1girl, solo");
    expect(state?.groups).toHaveLength(1);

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
    setAgentMode(false);
  });
});
