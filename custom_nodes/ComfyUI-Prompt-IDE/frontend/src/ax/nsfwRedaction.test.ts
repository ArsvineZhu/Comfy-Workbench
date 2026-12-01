import { afterEach, describe, expect, test } from "vitest";
import { applyCommand } from "../document/commands";
import { documentDiagnostics, freezeDocument, importRawPrompt } from "../document/compile";
import { effectiveContent, newId, pair } from "../document/model";
import { createDocumentStore } from "../document/store";
import type { StoredWork, TokenRun } from "../document/types";
import {
  createAgentApi,
  setAgentMode,
  setAxAccessMode,
  setAxNsfwCatalog,
  setAxPolicy,
  type AgentBridgeHost,
} from "./agentBridge";
import { EMPTY_NSFW_CATALOG, compileNsfwCatalog, parseNsfwCatalog, type AxNsfwCatalog } from "./nsfwCatalog";
import {
  REDACTED_IMAGE_TOKEN,
  REDACTED_TOKEN,
  compileRedactionMatcher,
  redactDocumentClone,
  scrubDiagnosticsForAgent,
} from "./redactionPolicy";
import { dumpAgentYaml, projectGroupsForAgent } from "./agentProjection";

const SAMPLE_CATALOG: AxNsfwCatalog = {
  loaded: true,
  tagCount: 11,
  sources: ["tags_enhanced.csv", "tags-test.json"],
  exact: ["69"],
  substring: ["breasts", "cumshot", "naked", "pussy", "ahegao"],
  boundary: ["ass", "black panties", "gore", "loli", "nude", "panties", "sex", "white panties"],
};

afterEach(() => {
  setAxNsfwCatalog(EMPTY_NSFW_CATALOG);
  setAxPolicy({ patterns: [], redactModelTriggers: false });
  setAgentMode(false);
});

function createNsfwHost(
  positiveRaws: string[] = ["si_endfield", "nude", "pussylips", "glasses", "dark-skinned_female", "(69:1.2)"],
  negativeRaws: string[] = ["hugebreasts", "bad hands"],
) {
  const baseDoc = importRawPrompt(
    { positive: "", negative: "", origin: pair(() => ({ kind: "manual" as const })) },
    { documentId: newId(), title: "NSFW 防护测试", newId },
  );
  const baseBlock = baseDoc.blocks[0]!;
  const inserted = applyCommand(
    baseDoc,
    {
      type: "insert-block",
      afterInstanceId: baseBlock.id,
      payload: {
        kind: "local",
        label: "主体词条",
        groups: [{
          title: "主体与服装",
          scope: { key: "work", label: "作品" },
          categories: [],
          items: {
            positive: positiveRaws.map((raw) => ({ raw, origin: { kind: "manual" as const } })),
            negative: negativeRaws.map((raw) => ({ raw, origin: { kind: "manual" as const } })),
          },
        }],
      },
    },
    { newId },
  );
  if (!inserted.ok) throw new Error(inserted.reason.message);
  const removed = applyCommand(inserted.change.document, { type: "remove", target: { kind: "block", instanceId: baseBlock.id } }, { newId });
  if (!removed.ok) throw new Error(removed.reason.message);
  const doc = removed.change.document;
  const frozen = freezeDocument(doc, { freezeId: newId(), createdAt: "2026-12-01T12:00:00Z" });
  const store = createDocumentStore(frozen, null, { workflowId: "wf-nsfw", nodeLocatorId: "1" });
  const firstGroup = effectiveContent(doc.blocks[0]!).groups[0]!;
  const host: AgentBridgeHost = {
    getStore: () => store,
    getTab: () => "editor",
    setTab: () => {},
    getSide: () => "positive",
    getActiveBlockId: () => doc.blocks[0]!.id,
    getActiveGroupId: () => firstGroup.id,
    selectGroup: () => true,
    save: async () => {
      const stored: StoredWork = { revision: "rev-nsfw", updatedAt: "2026-12-01T12:00:00Z", freeze: store.session.frozen };
      return { ok: true, data: stored };
    },
    getWorkflowTargets: () => [
      { key: "ref", role: "reference", label: "ref_pose.png", expectedNodeType: "LoadImage", inputName: "image" },
    ],
  };
  return { store, host, doc, blockId: doc.blocks[0]!.id, groupId: firstGroup.id };
}

describe("nsfwCatalog and unconditional AX redaction", () => {
  test("parseNsfwCatalog validates wire payloads and compileNsfwCatalog prevents SFW false positives", () => {
    expect(parseNsfwCatalog(null)).toEqual(EMPTY_NSFW_CATALOG);
    expect(parseNsfwCatalog({ loaded: true, tagCount: 5, exact: [], substring: [], boundary: [] })).toEqual(EMPTY_NSFW_CATALOG);

    const parsed = parseNsfwCatalog(SAMPLE_CATALOG);
    expect(parsed).toEqual(SAMPLE_CATALOG);

    const compiled = compileNsfwCatalog(parsed);
    expect(compiled.loaded).toBe(true);

    for (const hit of [
      "nude",
      "(nude:1.2)",
      "nakedgirl",
      "breasts",
      "hugebreasts",
      "pussylips",
      "white_panties",
      "black panties",
      "cumshot",
      "sex_from_behind",
      "ahegaostyle",
      "gore",
      "loli_vampire",
      "69",
      "(69:1.2)",
    ]) {
      expect(compiled.matchesText(hit), `expected match for ${hit}`).toBe(true);
    }

    for (const safe of [
      "glasses",
      "sunglasses",
      "assassin",
      "gothic_lolita",
      "dark-skinned_female",
      "(1girl:0.69)",
      "year_1969",
    ]) {
      expect(compiled.matchesText(safe), `unexpected match for ${safe}`).toBe(false);
    }
  });

  test("masks NSFW tags and substrings identically in restricted and full-access while freeing non-NSFW secrets in full-access", async () => {
    setAgentMode(true);
    setAxNsfwCatalog(SAMPLE_CATALOG);
    setAxPolicy({ patterns: ["si_endfield"], redactModelTriggers: false });

    const { store, host, blockId, groupId } = createNsfwHost();
    const firstGroup = effectiveContent(store.session.document.blocks[0]!).groups[0]!;
    const posRun = firstGroup.lanes.positive.runs[0] as TokenRun;
    const negRun = firstGroup.lanes.negative.runs[0] as TokenRun;

    expect(store.dispatch({
      type: "set-redacted",
      target: { kind: "item", instanceId: blockId, groupId, polarity: "positive", runId: posRun.id, itemId: posRun.items[0]!.id },
      redacted: true,
    }).ok).toBe(true);

    const api = createAgentApi(() => host);

    setAxAccessMode("restricted");
    const restricted = api.getState()!;
    expect(restricted.redaction.alwaysRedactNsfw).toBe(true);
    expect(restricted.redaction.nsfwCatalogLoaded).toBe(true);
    expect(restricted.redaction.nsfwTagCount).toBe(SAMPLE_CATALOG.tagCount);
    expect(restricted.positive).not.toContain("si_endfield");
    expect(restricted.positive).not.toContain("nude");
    expect(restricted.positive).not.toContain("pussylips");
    expect(restricted.positive).not.toContain("69:1.2");
    expect(restricted.positive).toContain("glasses");
    expect(restricted.positive).toContain("dark-skinned_female");
    expect(restricted.negative).not.toContain("hugebreasts");
    expect(restricted.workflowTargets[0]?.label).toBe(REDACTED_IMAGE_TOKEN);

    expect(api.dispatch({
      type: "edit-raw",
      target: { kind: "item", instanceId: blockId, groupId, polarity: "positive", runId: posRun.id, itemId: posRun.items[0]!.id },
      raw: "edited_non_nsfw",
    })).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    setAxAccessMode("full-access");
    const full = api.getState()!;
    expect(full.accessMode).toBe("full-access");
    expect(full.imageAccess).toBe(true);
    expect(full.workflowTargets[0]?.label).toBe("ref_pose.png");
    expect(full.positive).toContain("si_endfield");
    expect(full.positive).toContain("glasses");
    expect(full.positive).toContain("dark-skinned_female");
    expect(full.positive).not.toContain("nude");
    expect(full.positive).not.toContain("pussylips");
    expect(full.positive).not.toContain("69:1.2");
    expect(full.negative).not.toContain("hugebreasts");
    expect(full.positive).toContain(REDACTED_TOKEN);

    const yaml = api.exportYaml()!;
    expect(yaml).toContain("si_endfield");
    expect(yaml).toContain("glasses");
    expect(yaml).not.toContain("nude");
    expect(yaml).not.toContain("pussylips");
    expect(yaml).not.toContain("hugebreasts");

    const restrictedMatcher = compileRedactionMatcher({ patterns: ["si_endfield"], redactModelTriggers: false }, "restricted", SAMPLE_CATALOG);
    const derivedFull = restrictedMatcher.toFullAccess();
    expect(derivedFull.matchesText("nude")).toBe(true);
    expect(derivedFull.matchesText("pussylips")).toBe(true);
    expect(derivedFull.matchesText("si_endfield")).toBe(false);
    const projected = projectGroupsForAgent(
      store.session.document,
      redactDocumentClone(store.session.document, derivedFull),
      "full-access",
      restrictedMatcher,
    );
    expect(projected[0]?.positive).toContain("si_endfield");
    expect(projected[0]?.positive).toContain("glasses");
    expect(projected[0]?.positive).not.toContain("nude");
    expect(projected[0]?.positive).not.toContain("pussylips");
    const projectedRaws = projected[0]?.items.positive.map((entry) => entry.raw) ?? [];
    expect(projectedRaws).toContain("si_endfield");
    expect(projectedRaws).toContain("glasses");
    expect(projectedRaws).not.toContain("nude");
    expect(projectedRaws).not.toContain("pussylips");
    expect(dumpAgentYaml(store.session.document, "full-access", restrictedMatcher)).not.toContain("pussylips");

    const nsfwEditBlocked = api.dispatch({
      type: "edit-raw",
      target: { kind: "item", instanceId: blockId, groupId, polarity: "positive", runId: posRun.id, itemId: posRun.items[1]!.id },
      raw: "1boy",
    });
    expect(nsfwEditBlocked).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    const nsfwWeightBlocked = api.dispatch({
      type: "set-weight",
      target: { instanceId: blockId, groupId, polarity: "positive", runId: posRun.id, itemId: posRun.items[5]!.id },
      mode: "wrap",
      value: "1.5",
    });
    expect(nsfwWeightBlocked).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    const nsfwNegBlocked = api.dispatch({
      type: "remove",
      target: { kind: "item", instanceId: blockId, groupId, polarity: "negative", runId: negRun.id, itemId: negRun.items[0]!.id },
    });
    expect(nsfwNegBlocked).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    const nonNsfwOk = api.dispatch({
      type: "edit-raw",
      target: { kind: "item", instanceId: blockId, groupId, polarity: "positive", runId: posRun.id, itemId: posRun.items[0]!.id },
      raw: "edited_non_nsfw",
    });
    expect(nonNsfwOk.ok).toBe(true);
    expect(JSON.stringify(nonNsfwOk)).toContain("edited_non_nsfw");
    expect(JSON.stringify(nonNsfwOk)).not.toContain("nude");
    expect(JSON.stringify(nonNsfwOk)).not.toContain("pussylips");

    const saved = await api.save();
    expect(saved.ok).toBe(true);
    expect(JSON.stringify(saved)).not.toContain("nude");
    expect(JSON.stringify(saved)).not.toContain("pussylips");
    expect(JSON.stringify(saved)).not.toContain("hugebreasts");

    expect(api.dispatch({ type: "replace-entire-prompt", positive: "clean", negative: "" })).toMatchObject({
      ok: false,
      reason: { code: "REDACTED_TARGET" },
    });
    expect(api.importYaml("title: overwrite\ngroups:\n  - name: g\n    positive: clean\n", "replace")).toMatchObject({
      ok: false,
      reason: { code: "REDACTED_TARGET" },
    });

    const diagHost = createNsfwHost(["nude", "nude"], ["nude"]);
    const rawDiags = documentDiagnostics(diagHost.store.session.frozen);
    expect(rawDiags.length).toBeGreaterThan(0);
    const scrubbed = scrubDiagnosticsForAgent(diagHost.doc, rawDiags, "full-access", derivedFull);
    expect(JSON.stringify(scrubbed)).not.toContain("nude");
    expect(JSON.stringify(scrubbed)).toContain(REDACTED_TOKEN);
  });

  test("blocks undo and redo steps touching NSFW content even in full-access mode", () => {
    setAgentMode(true);
    setAxNsfwCatalog(SAMPLE_CATALOG);
    const { store, host, blockId, groupId } = createNsfwHost(["glasses"], []);
    const firstGroup = effectiveContent(store.session.document.blocks[0]!).groups[0]!;
    const posRun = firstGroup.lanes.positive.runs[0] as TokenRun;

    expect(store.dispatch({
      type: "insert-items",
      target: { instanceId: blockId, groupId, polarity: "positive", runId: posRun.id, afterItemId: posRun.items[0]!.id },
      items: [{ raw: "hugebreasts", origin: { kind: "manual" } }],
    }).ok).toBe(true);

    setAxAccessMode("full-access");
    const api = createAgentApi(() => host);
    expect(api.undo()).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });

    expect(store.undo().ok).toBe(true);
    expect(api.redo()).toMatchObject({ ok: false, reason: { code: "REDACTED_TARGET" } });
  });
});
