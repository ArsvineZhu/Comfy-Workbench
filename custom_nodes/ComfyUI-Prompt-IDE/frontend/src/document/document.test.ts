import { describe, expect, test } from "vitest";
import main from "../../../fixtures/prompt-document.json";
import cases from "../../../fixtures/prompt-edit-cases.json";
import expected from "../../../fixtures/expected-prompts.json";
import v4 from "../../../fixtures/v4-workflow.json";
import { applyCommand } from "./commands";
import { compileDocument, freezeDocument, importRawPrompt } from "./compile";
import { newId, resolveNode } from "./model";
import { inspectPromptSyntax, previewPartition } from "./raw";
import type { EditCommand, PromptDocument } from "./types";
import { validateDocument, validateFreeze } from "./validate";

describe("document fixtures", () => {
  test("splits top-level semicolons and commas without reformatting the source", () => {
    const raw = "  (cunnystyle:1.2); masterpiece, text\\;literal; (a;b), \"c;d\"\r\nnext  ";
    const result = previewPartition(raw);
    if (result.kind !== "partition") throw new Error(result.reason);
    const { prefix, items, suffix } = result.partition;
    expect(items.map(({ raw: range }) => raw.slice(range.start, range.end))).toEqual([
      "(cunnystyle:1.2)", "masterpiece", "text\\;literal", "(a;b)", "\"c;d\"\r\nnext",
    ]);
    const ranges = [prefix, ...items.flatMap(({ before, raw }) => [before, raw]), suffix];
    expect(ranges.map(({ start, end }) => raw.slice(start, end)).join("")).toBe(raw);
  });

  test("locates bracket problems and distinguishes possible tag literals from emphasis", () => {
    const positive = "📸 [mistake), name_(series), (sharp), (bright:1.2), name_\\(literal\\), name_(accent:+1.25e-1), woman's coat";
    const negative = "blur}";
    const document = importRawPrompt({ positive, negative, origin: {
      positive: { kind: "manual" }, negative: { kind: "manual" },
    } }, { documentId: newId(), title: "", newId });
    const compiled = compileDocument(document);
    const mismatch = positive.indexOf(")");
    const literal = positive.indexOf("(series)");
    expect(compiled.diagnostics).toMatchObject([
      { code: "MISMATCHED_DELIMITER", severity: "warning", targets: [{ kind: "run", polarity: "positive" }],
        location: { polarity: "positive", outputRange: { start: mismatch, end: mismatch + 1 } } },
      { code: "POSSIBLE_LITERAL_PARENTHESIS", severity: "info", targets: [{ kind: "run", polarity: "positive" }],
        location: { polarity: "positive", outputRange: { start: literal, end: literal + "(series)".length } } },
      { code: "UNMATCHED_DELIMITER", severity: "warning", targets: [{ kind: "run", polarity: "negative" }],
        location: { polarity: "negative", outputRange: { start: 4, end: 5 } } },
    ]);
    expect(compiled).toMatchObject({ positive, negative });
  });

  test("keeps quoted delimiters out of split boundaries while diagnosing unclosed CLIP parentheses", () => {
    const raw = '"warm (light; soft"; masterpiece';
    const result = previewPartition(raw);
    if (result.kind !== "partition") throw new Error(result.reason);
    expect(result.partition.items.map(({ raw: range }) => raw.slice(range.start, range.end))).toEqual([
      '"warm (light; soft"', "masterpiece",
    ]);
    const opening = raw.indexOf("(");
    expect(inspectPromptSyntax(raw)).toMatchObject([
      { code: "UNMATCHED_DELIMITER", range: { start: opening, end: opening + 1 } },
    ]);
    expect(inspectPromptSyntax('"name_(series)"').map(({ code }) => code)).toEqual(["POSSIBLE_LITERAL_PARENTHESIS"]);
    expect(inspectPromptSyntax("visible \\\\(literal)")).toMatchObject([{ code: "UNMATCHED_DELIMITER" }]);
  });

  test("checks delimiter balance across raw runs and locates both sides of a mismatch", () => {
    const document = importRawPrompt({ positive: "(soft", negative: "", origin: {
      positive: { kind: "manual" }, negative: { kind: "manual" },
    } }, { documentId: newId(), title: "", newId });
    const block = document.blocks[0];
    if (!block || block.kind !== "local") throw new Error("Expected an imported local block");
    const firstGroup = block.content.groups[0];
    if (!firstGroup) throw new Error("Expected a group in local block");
    const target = { instanceId: block.id, groupId: firstGroup.id, polarity: "positive" as const,
      runId: null, afterItemId: null };
    const add = (raw: string) => {
      const result = applyCommand(document, { type: "insert-items", target, items: [{ raw }] }, { newId });
      if (!result.ok) throw new Error(result.reason.message);
      return compileDocument(result.change.document);
    };
    expect(add("light)")).toMatchObject({ positive: "(soft, light)", diagnostics: [] });
    expect(add("light]")).toMatchObject({ positive: "(soft, light]", diagnostics: [
      { code: "MISMATCHED_DELIMITER", targets: [{ kind: "item", polarity: "positive" }, { kind: "run", polarity: "positive" }] },
    ] });
  });

  test("compiles the example document, including source-map raw ranges", () => {
    const document = validateDocument(main);
    const compiled = compileDocument(document);
    expect(compiled.positive).toBe(expected.positive);
    expect(compiled.negative).toBe(expected.negative);
    for (const side of ["positive", "negative"] as const) {
      let end = 0;
      for (const entry of compiled.sourceMap[side]) {
        expect(entry.start).toBe(end);
        if (entry.part === "raw") {
          const owner = resolveNode(document, entry.owner)!;
          const raw = owner.item?.raw ?? (owner.run?.kind === "opaque" ? owner.run.raw : "");
          expect(compiled[side].slice(entry.start, entry.end)).toBe(raw.slice(entry.rawRange!.start, entry.rawRange!.end));
        }
        end = entry.end;
      }
      expect(end).toBe(compiled[side].length);
    }
    const freeze = freezeDocument(document, { freezeId: newId(), createdAt: new Date().toISOString() });
    expect(validateFreeze(JSON.parse(JSON.stringify(freeze)))).toEqual(freeze);
    expect(() => validateFreeze({ ...freeze, positive: "different" })).toThrow();
  });

  test("imports the untouched v4 #29 and #30 strings byte-for-byte", () => {
    const prompt = (id: number) => v4.nodes.find((node) => node.id === id)!.widgets_values![0] as string;
    const positive = prompt(29);
    const negative = prompt(30);
    const document = importRawPrompt({ positive, negative, origin: {
      positive: { kind: "import", source: "v4", nodeId: "29", originalRange: { start: 0, end: positive.length } },
      negative: { kind: "import", source: "v4", nodeId: "30", originalRange: { start: 0, end: negative.length } },
    } }, { documentId: newId(), title: "v4", newId });
    const actual = compileDocument(validateDocument(document));
    const utf8 = new TextEncoder();
    expect(utf8.encode(actual.positive)).toEqual(utf8.encode(positive));
    expect(utf8.encode(actual.negative)).toEqual(utf8.encode(negative));
  });

  for (const example of cases.cases) {
    test(example.id, () => {
      const data = cases.bases[example.base as keyof typeof cases.bases];
      const base = validateDocument("fixture" in data ? main : data);
      const untouched = structuredClone(base);
      const ids = [...(example.newIds ?? [])];
      const context = { newId: () => {
        const id = ids.shift();
        if (!id) throw new Error("Fixture did not expect another ID");
        return id;
      } };
      let document: PromptDocument = base;
      for (const command of example.commands) {
        const result = applyCommand(document, command as EditCommand, context);
        if (example.expectedRejection) expect(result).toMatchObject({ ok: false, reason: { code: example.expectedRejection } });
        else {
          expect(result).toMatchObject({ ok: true });
          if (result.ok) document = result.change.document;
        }
      }
      expect(base).toEqual(untouched);
      expect(ids).toEqual([]);
      expect(compileDocument(document)).toMatchObject(example.expected);
      if (example.id === "cross-group-move") {
        expect(JSON.stringify(document)).toContain(example.newIds![0]);
        const command = example.commands[0];
        if (command?.type === "move-item" && "source" in command && command.source) expect(JSON.stringify(document)).not.toContain(command.source.itemId);
      }
      if (example.id === "edit-then-reset-camera-item") expect(document).toEqual(base);
      if (example.id === "replace-entire-prompt") expect(document).toMatchObject({ id: base.id, title: base.title, references: base.references });
    });
  }

  cases.partitionPreviews.forEach(({ raw, options, expected }, index) => {
    test(`partition ${index} ${expected.kind}`, () => {
      expect(previewPartition(raw, options as Parameters<typeof previewPartition>[1])).toMatchObject(expected);
    });
  });
});
