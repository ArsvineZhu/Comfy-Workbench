import { parseDocument, stringify } from "yaml";
import { freezeDocument } from "./compile";
import { newBlock, newGroup, newId, pair } from "./model";
import type { FrozenPromptDocument, PromptDocument, PromptGroup, PromptLane } from "./types";
import { validateDocument } from "./validate";

function fields(value: unknown, allowed: readonly string[], label: string): Map<string, unknown> {
  if (!(value instanceof Map)) throw new Error(`${label}应为键值映射。`);
  for (const key of value.keys()) {
    if (!allowed.includes(key)) throw new Error(`${label}包含未知字段 ${key}。`);
  }
  return value;
}

function textField(values: Map<string, unknown>, key: string, label: string): string | undefined {
  if (!values.has(key)) return undefined;
  const text = values.get(key);
  if (typeof text !== "string") throw new Error(`${label}的 ${key} 应为文本。`);
  return text;
}

export function loadYamlPrompt(text: string, filename: string): FrozenPromptDocument {
  const parsed = parseDocument(text, { version: "1.2", stringKeys: true });
  const issue = parsed.errors[0] ?? parsed.warnings[0];
  if (issue) throw new Error(`YAML 读取失败。 ${issue.message}`);

  const context = { freezeId: newId(), createdAt: new Date().toISOString() };
  if (parsed.get("kind") === "prompt-ide.document") {
    const document = validateDocument(parsed.toJS());
    return freezeDocument({ ...document, id: newId() }, context);
  }

  const root = fields(parsed.toJS({ mapAsMap: true }), ["title", "groups"], "文件");
  const entries = root.get("groups");
  if (!Array.isArray(entries)) throw new Error("文件的 groups 应为分组列表。");
  const title = textField(root, "title", "文件") ?? (filename.replace(/\.(?:prompt\.)?ya?ml$/i, "") || "导入提示词");
  const groups = entries.map((value: unknown, index): PromptGroup => {
    const label = `第 ${index + 1} 组`;
    const entry = fields(value, ["name", "positive", "negative", "note", "enabled"], label);
    const name = textField(entry, "name", label);
    if (!name?.trim()) throw new Error(`${label}需要填写 name。`);
    const note = textField(entry, "note", label);
    const enabled = entry.has("enabled") ? entry.get("enabled") : true;
    if (typeof enabled !== "boolean") throw new Error(`${label}的 enabled 应为 true 或 false。`);

    const group = newGroup({ title: name, scope: { key: "work", label: "作品" }, categories: [], items: pair(() => []) }, newId);
    group.enabled = enabled;
    if (note !== undefined) group.note = note;
    group.lanes = pair((side): PromptLane => {
      const raw = textField(entry, side, label);
      return {
        enabled: true, separator: ", ",
        runs: raw ? [{
          id: newId(), kind: "opaque", enabled: true, locked: false, before: null, raw,
          origin: { kind: "import", source: filename, field: side, originalRange: { start: 0, end: raw.length } },
        }] : [],
      };
    });
    return group;
  });

  return freezeDocument({
    kind: "prompt-ide.document", id: newId(), title, references: [], blockSeparator: pair(() => ", "),
    blocks: [{ ...newBlock(newId()), kind: "local", content: { groups, groupSeparator: pair(() => ", ") } }],
  }, context);
}

export function dumpYamlPrompt(document: PromptDocument): string {
  return stringify(document, { lineWidth: 0, aliasDuplicateObjects: false });
}
