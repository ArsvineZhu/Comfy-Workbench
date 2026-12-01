import { effectiveContent, newBlock, pair, polarities } from "./model";
import { inspectPromptSyntax } from "./raw";
import type {
  CompiledPrompt, DocumentDiagnostic, FreezeContext, FrozenPromptDocument, ImportContext,
  ItemOrigin, NodeLocator, Pair, Polarity, PromptContent, PromptDocument, PromptGroup,
  RawPromptInput, SourceMapSegment,
} from "./types";

type Chunk = { text: string; owner: NodeLocator; part: SourceMapSegment["part"]; origin?: ItemOrigin };
type Child = { enabled: boolean };
type LabelTracker = (key: string, owner: NodeLocator) => void;
const observations = new WeakMap<FrozenPromptDocument, DocumentDiagnostic[]>();

function chunk(text: string, owner: NodeLocator, part: Chunk["part"], origin?: ItemOrigin): Chunk[] {
  return text.length ? [{ text, owner, part, origin }] : [];
}

function sequence<T extends Child>(
  children: T[], separator: string, before: (child: T) => string | null,
  owner: (child: T) => NodeLocator, body: (child: T) => Chunk[],
): Chunk[] {
  const result: Chunk[] = [];
  for (const child of children) {
    if (!child.enabled) continue;
    const segments = body(child);
    if (!segments.length) continue;
    const gap = before(child);
    if (result.length) result.push(...chunk(gap ?? separator, owner(child), gap === null ? "default-separator" : "before"));
    result.push(...segments);
  }
  return result;
}

function compileGroupChunks(
  group: PromptGroup,
  instanceId: string,
  polarity: Polarity,
  track?: LabelTracker,
): Chunk[] {
  const lane = group.lanes[polarity];
  if (!lane.enabled) return [];
  const location = { instanceId, groupId: group.id, polarity };
  return sequence(lane.runs, lane.separator, (run) => run.before, (run) => ({ kind: "run", ...location, runId: run.id }), (run) => {
    const runLocation = { ...location, runId: run.id };
    const owner: NodeLocator = { kind: "run", ...runLocation };
    if (run.kind === "opaque") {
      if (run.raw) track?.(run.raw, owner);
      return chunk(run.raw, owner, "raw", run.origin);
    }
    const entries = sequence(run.items, run.separator, (item) => item.before,
      (item) => ({ kind: "item", ...runLocation, itemId: item.id }), (item) => {
        const itemOwner: NodeLocator = { kind: "item", ...runLocation, itemId: item.id };
        if (item.raw.length) {
          const key = item.interpretation.kind === "tag" ? item.interpretation.canonical ?? item.raw : item.raw;
          track?.(key, itemOwner);
        }
        return chunk(item.raw, itemOwner, "raw", item.origin);
      });
    return entries.length ? [...chunk(run.prefix, owner, "prefix"), ...entries, ...chunk(run.suffix, owner, "suffix")] : [];
  });
}

function compileContentChunks(
  content: PromptContent,
  instanceId: string,
  polarity: Polarity,
  track?: LabelTracker,
): Chunk[] {
  return sequence(
    content.groups,
    content.groupSeparator[polarity],
    (group) => group.before[polarity],
    (group) => ({ kind: "group", instanceId, groupId: group.id }),
    (group) => compileGroupChunks(group, instanceId, polarity, track),
  );
}

export function compileContent(content: PromptContent, instanceId = ""): Pair<string> {
  return pair((polarity) => compileContentChunks(content, instanceId, polarity).map(({ text }) => text).join(""));
}

export function compileGroup(
  group: PromptGroup,
  instanceId = "",
  groupSeparator: Pair<string> = { positive: ", ", negative: ", " },
): Pair<string> {
  return pair((polarity) =>
    compileContentChunks({ groupSeparator, groups: [{ ...group, enabled: true }] }, instanceId, polarity)
      .map(({ text }) => text)
      .join(""),
  );
}

export function importRawPrompt(input: RawPromptInput, context: ImportContext): PromptDocument {
  const block = newBlock(context.newId());
  const groupId = context.newId();
  return {
    kind: "prompt-ide.document", id: context.documentId, title: context.title,
    references: [], blockSeparator: pair(() => "\n"),
    blocks: [{
      ...block, kind: "local", label: "导入文本",
      content: { groupSeparator: pair(() => "\n"), groups: [{
        id: groupId, title: "导入文本", scope: { key: "work", label: "作品" }, categories: [],
        enabled: true, locked: false, before: pair(() => null),
        lanes: pair((polarity) => ({
          enabled: true, separator: ", ",
          runs: [{
            id: context.newId(), kind: "opaque", enabled: true, locked: false,
            before: null, raw: input[polarity], origin: importedOrigin(input.origin[polarity], input[polarity]),
          }],
        })),
      }] },
    }],
  };
}

function importedOrigin(origin: ItemOrigin, raw: string): ItemOrigin {
  if (origin.kind === "import" && !origin.originalRange) return { ...origin, originalRange: { start: 0, end: raw.length } };
  return origin;
}

function syntaxDiagnostics(text: string, polarity: Polarity, sourceMap: SourceMapSegment[]): DocumentDiagnostic[] {
  return inspectPromptSyntax(text).map(({ code, severity, message, range, related }) => {
    const owners = new Map<string, NodeLocator>();
    for (const index of [range.start, range.end - 1, related ?? range.start]) {
      const segment = sourceMap.find(({ start, end }) => start <= index && index < end);
      if (segment) owners.set(JSON.stringify(segment.owner), segment.owner);
    }
    return { code, severity, message, targets: [...owners.values()], location: { polarity, outputRange: range } };
  });
}

export function compileDocument(document: PromptDocument): CompiledPrompt {
  const labels = pair(() => new Map<string, NodeLocator[]>());
  const compiled = pair((polarity) => {
    const track = (key: string, owner: NodeLocator) => {
      const occurrences = labels[polarity].get(key) ?? [];
      occurrences.push(owner);
      labels[polarity].set(key, occurrences);
    };
    const blockOwner = (block: { id: string }): NodeLocator => ({ kind: "block", instanceId: block.id });
    const fragments = sequence(document.blocks, document.blockSeparator[polarity], (block) => block.before[polarity], blockOwner, (block) =>
      compileContentChunks(effectiveContent(block), block.id, polarity, track));
    let end = 0;
    const sourceMap = fragments.map<SourceMapSegment>(({ text, owner, part, origin }) => {
      const start = end;
      end += text.length;
      return {
        start, end, owner, part,
        ...(part === "raw" ? { rawRange: { start: 0, end: text.length } } : {}),
        ...(origin ? { origin } : {}),
      };
    });
    return { text: fragments.map(({ text }) => text).join(""), sourceMap };
  });
  const diagnostics: DocumentDiagnostic[] = [];
  for (const side of polarities) {
    for (const issue of syntaxDiagnostics(compiled[side].text, side, compiled[side].sourceMap)) diagnostics.push(issue);
    for (const [key, targets] of labels[side]) {
      if (targets.length > 1) diagnostics.push({ code: "DUPLICATE_TEXT", severity: "info", message: `重复描述：${key}`, targets });
    }
  }
  for (const [key, targets] of labels.positive) {
    const negative = labels.negative.get(key);
    if (negative) diagnostics.push({ code: "POSITIVE_NEGATIVE_TEXT", severity: "warning", message: `正负两侧都有：${key}`, targets: [...targets, ...negative] });
  }
  return {
    positive: compiled.positive.text, negative: compiled.negative.text,
    sourceMap: pair((side) => compiled[side].sourceMap), diagnostics,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function freezeDocument(document: PromptDocument, context: FreezeContext): FrozenPromptDocument {
  const copy = structuredClone(document);
  const { positive, negative, sourceMap, diagnostics } = compileDocument(copy);
  const freeze = deepFreeze({ ...context, document: copy, positive, negative, sourceMap });
  observations.set(freeze, diagnostics);
  return freeze;
}

export function documentDiagnostics(freeze: FrozenPromptDocument): DocumentDiagnostic[] {
  const cached = observations.get(freeze);
  if (cached) return cached;
  const { diagnostics } = compileDocument(freeze.document);
  observations.set(freeze, diagnostics);
  return diagnostics;
}
