import { describe, expect, it } from "vitest";
import { applyCommand } from "./commands";
import { compileDocument } from "./compile";
import { newId } from "./model";
import { previewPartition } from "./raw";
import { validateFreeze } from "./validate";
import { dumpYamlPrompt, loadYamlPrompt } from "./yamlPrompt";

describe("YAML prompt import", () => {
  it("keeps notes, groups and raw prompts while compiling only enabled groups", () => {
    const freeze = loadYamlPrompt(String.raw`
title: 样稿
groups:
  - name: 光影
    positive: |-
      (warm light:1.2), watercolor_\(medium\)
      # prompt text
    negative: overexposed
  - name: 备选
    note: 保留备用
    enabled: false
    positive: cold light
  - name: 耳形
    note: 防止异常耳朵
    negative: cat ears, animal ears # editor comment
`, "sample.prompt.yaml");
    const block = validateFreeze(freeze).document.blocks[0];
    expect(block?.kind).toBe("local");
    if (!block || block.kind !== "local") throw new Error("Expected local groups");
    expect(block.content.groups.map(({ title, note, enabled }) => ({ title, note, enabled }))).toEqual([
      { title: "光影", note: undefined, enabled: true },
      { title: "备选", note: "保留备用", enabled: false },
      { title: "耳形", note: "防止异常耳朵", enabled: true },
    ]);
    expect(block.content.groups[1]?.lanes.positive.runs[0]).toMatchObject({ raw: "cold light", kind: "opaque" });
    expect(freeze.positive).toBe(String.raw`(warm light:1.2), watercolor_\(medium\)` + "\n# prompt text");
    expect(freeze.negative).toBe("overexposed, cat ears, animal ears");
  });

  it("rejects ambiguous keys and invalid group values", () => {
    expect(() => loadYamlPrompt("groups: []\ngroups: []", "x.yaml")).toThrow("YAML 读取失败");
    expect(() => loadYamlPrompt("groups: [{name: 角色, enabled: \"false\"}]", "x.yaml")).toThrow("enabled");
  });

  it("round-trips a document cleanly via dumpYamlPrompt and loadYamlPrompt", () => {
    const original = loadYamlPrompt(`
title: 逆光练习
groups:
  - name: 光影
    note: 主光影
    positive: rim light, (sunbeam:1.2)
    negative: overexposed
  - name: 备选方案
    enabled: false
    positive: flat lighting
`, "lighting.yaml");
    const yaml = dumpYamlPrompt(original.document);
    const reimported = loadYamlPrompt(yaml, "roundtrip.yaml");
    expect(reimported.document.title).toBe("逆光练习");
    expect(reimported.positive).toBe(original.positive);
    expect(reimported.negative).toBe(original.negative);
    const firstBlock = reimported.document.blocks[0];
    const groups = firstBlock?.kind === "local" ? firstBlock.content.groups : [];
    expect(groups.map((g) => ({ title: g.title, note: g.note, enabled: g.enabled }))).toEqual([
      { title: "光影", note: "主光影", enabled: true },
      { title: "备选方案", note: undefined, enabled: false },
    ]);
  });

  it("retains separators, editable tokens and disabled items across a YAML export", () => {
    const { document } = loadYamlPrompt(`
groups:
  - name: 模型触发
    positive: "(rim light:1.2);\\r\\n best_quality, \\\\(medium\\\\)  "
  - name: 光影
    note: 保持留白。
    positive: moonlight
    negative: flat lighting
`, "sample.yaml");
    const block = document.blocks[0];
    if (block?.kind !== "local") throw new Error("Expected local groups");
    const [first, second] = block.content.groups;
    const run = first?.lanes.positive.runs[0];
    if (!first || !second || run?.kind !== "opaque") throw new Error("Expected an original fragment");
    const source = structuredClone(document);
    const sourceBlock = source.blocks[0];
    if (sourceBlock?.kind !== "local") throw new Error("Expected local groups");
    sourceBlock.content.groupSeparator.positive = ";\r\n";
    const proposal = previewPartition(run.raw, { separators: [",", ";", "newline"] });
    if (proposal.kind !== "partition") throw new Error(proposal.reason);
    const target = { instanceId: block.id, groupId: first.id, polarity: "positive" as const, runId: run.id };
    const result = applyCommand(source, { type: "split-raw-run", target, partition: proposal.partition }, { newId });
    if (!result.ok) throw new Error(result.reason.message);
    const split = result.change.document;
    const splitBlock = split.blocks[0];
    const tokens = splitBlock?.kind === "local" ? splitBlock.content.groups[0]?.lanes.positive.runs[0] : undefined;
    const token = tokens?.kind === "tokens" ? tokens.items[1] : undefined;
    if (!token) throw new Error("Expected split tokens");
    const disabled = applyCommand(split, { type: "set-enabled", target: {
      ...target, kind: "item", itemId: token.id,
    }, enabled: false }, { newId });
    if (!disabled.ok) throw new Error(disabled.reason.message);
    const authored = disabled.change.document;
    const imported = loadYamlPrompt(dumpYamlPrompt(authored), "export.prompt.yaml");
    expect(imported.document.id).not.toBe(authored.id);
    expect({ ...imported.document, id: authored.id }).toEqual(authored);
    const { positive, negative, sourceMap } = compileDocument(authored);
    expect(imported).toMatchObject({ positive, negative, sourceMap });
    expect(imported.positive).toContain(";\r\nmoonlight");
  });
});
