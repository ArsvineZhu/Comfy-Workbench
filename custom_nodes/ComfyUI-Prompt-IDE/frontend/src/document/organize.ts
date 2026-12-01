import { freezeDocument } from "./compile";
import { createPresetGroup, PRODUCTION_PROMPT_NODE_ID, PRODUCTION_WORKFLOW_ID, promptGroupCatalog } from "./groupCatalog";
import { descendants, effectiveContent, lockPath, newBlock, newId, pair, polarities, same } from "./model";
import { inspectWeight } from "./raw";
import type {
  DocumentStore, EditResult, EditorBinding, FrozenPromptDocument, ItemOrigin, Pair,
  Polarity, PromptBlock, PromptDocument, PromptLane, PromptRun, TokenRun,
} from "./types";

type Range = readonly [start: number, end: number];
type Purpose = { key: string; title: string; positive?: Range; negative?: Range };

// Authored spans of v4 nodes 29 and 30, with inter-section separators between spans.
const v4Portrait: readonly Purpose[] = [
  { key: "model-triggers", title: "模型触发", positive: [0, 31] },
  { key: "quality", title: "画质与色调", positive: [33, 124], negative: [0, 104] },
  { key: "character", title: "人物锚定", positive: [126, 353], negative: [106, 346] },
  { key: "wardrobe", title: "服装与配饰", positive: [355, 651] },
  { key: "composition", title: "构图与背景", positive: [653, 722], negative: [348, 417] },
  { key: "lighting", title: "光影设定", negative: [419, 632] },
  { key: "medium", title: "媒介限制", negative: [634, 649] },
  { key: "pose", title: "姿态与角色限制", negative: [651, 737] },
  { key: "finish", title: "线条与材质", negative: [739, 817] },
];

const portraitSource = {
  positive: { length: 722, sha256: "c06466a9b21d7867c21e3a41f35b97246e31d90f9720d25615ee7c90c035043a" },
  negative: { length: 817, sha256: "10ad4df0a7ed2e2873137494a32a4a5c16e537434296c9c38fb4e8aab56d5751" },
};
const styleTrigger: Range = [19, 31];

export type PromptOrganizationPreset = "portrait" | "empty";
export interface PreparedPromptOrganization {
  readonly binding: EditorBinding;
  readonly sourceFreezeId: string;
  readonly groupTitles: readonly string[];
  readonly snapshot: FrozenPromptDocument;
}
type Preparation = { ok: true; plan: PreparedPromptOrganization } | { ok: false; message: string };
type SectionPart = { before: string | null; run: PromptRun };
type SectionParts = Map<string, SectionPart>;
type Portion = { key: string; range: Range };

function isBlockTreeUnlocked(document: PromptDocument, block: PromptBlock): boolean {
  return !descendants(document, { kind: "block", instanceId: block.id }).some(
    (target) => lockPath(document, target).length > 0,
  );
}

function appendEmptyGroups(document: PromptDocument): { document: PromptDocument; titles: string[] } | undefined {
  const existing = new Set(document.blocks.flatMap((block) => effectiveContent(block).groups.map((group) => group.title)));
  const groups = promptGroupCatalog
    .filter(({ title }) => !existing.has(title))
    .map((preset) => createPresetGroup(preset.key, preset.title));
  if (!groups.length) return;
  const targetBlock = document.blocks.find(
    (block): block is Extract<PromptBlock, { kind: "local" }> => block.kind === "local" && isBlockTreeUnlocked(document, block),
  );
  if (targetBlock) {
    const blockIndex = document.blocks.indexOf(targetBlock);
    const updatedBlock: PromptBlock = {
      ...targetBlock,
      content: { ...targetBlock.content, groups: [...targetBlock.content.groups, ...groups] },
    };
    return {
      document: {
        ...document,
        blocks: document.blocks.map((block, index) => index === blockIndex ? updatedBlock : block),
      },
      titles: groups.map((group) => group.title),
    };
  }
  return {
    document: { ...document, blocks: [...document.blocks, {
      ...newBlock(newId()), kind: "local", label: "用途分区", content: { groupSeparator: pair(() => "\n"), groups },
    }] },
    titles: groups.map((group) => group.title),
  };
}

function plainImportLane(lane: PromptLane): PromptRun | undefined {
  const [run] = lane.runs;
  if (!run || !lane.enabled || lane.runs.length !== 1 || !run.enabled || run.locked ||
      (run.origin.kind !== "import" && run.origin.kind !== "manual")) return;
  if (run.kind === "tokens" && (!run.items.length || run.items.some((item) =>
    !item.enabled || item.locked || !item.raw.length || (item.origin.kind !== "import" && item.origin.kind !== "manual")))) return;
  return run;
}

async function digest(text: string): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function authoredShift(raw: string, side: Polarity): Promise<number | undefined> {
  const source = portraitSource[side];
  if (raw.length === source.length && await digest(raw) === source.sha256) return 0;
  if (side === "negative") return undefined;
  const [start, authoredEnd] = styleTrigger;
  const end = raw.indexOf(")", start) + 1;
  if (end <= start) return undefined;
  const parsed = inspectWeight(raw.slice(start, end));
  if (parsed.kind !== "outer-weight") return undefined;
  const unweighted = raw.slice(0, start + parsed.contentRange.end) + ")" + raw.slice(end);
  if (unweighted.length === source.length && await digest(unweighted) === source.sha256) return end - authoredEnd;
  return undefined;
}

function portions(side: Polarity): Portion[] {
  return v4Portrait.flatMap((purpose) => {
    const range = purpose[side];
    return range ? [{ key: purpose.key, range }] : [];
  });
}

function shifted(offset: number, shift: number): number {
  return offset >= styleTrigger[1] ? offset + shift : offset;
}

function sliceOrigin(origin: ItemOrigin, start: number, end: number): ItemOrigin {
  if (origin.kind !== "import" || !origin.originalRange) return origin;
  const base = origin.originalRange.start;
  return { ...origin, originalRange: { start: base + start, end: base + end } };
}

function sectionOrigin(origin: ItemOrigin, side: Polarity, rawLength: number, first: number, last: number, shift?: number): ItemOrigin {
  if (origin.kind !== "import" || !origin.originalRange) return origin;
  const originalLength = origin.originalRange.end - origin.originalRange.start;
  if (shift !== undefined && originalLength === rawLength) return sliceOrigin(origin, shifted(first, shift), shifted(last, shift));
  if (originalLength === portraitSource[side].length) return sliceOrigin(origin, first, last);
  return origin;
}

function splitOpaque(run: Extract<PromptRun, { kind: "opaque" }>, side: Polarity, shift: number): SectionParts {
  let end = 0;
  return new Map(portions(side).map(({ key, range: [first, last] }, index) => {
    const start = shifted(first, shift);
    const next = shifted(last, shift);
    const before = index === 0 ? null : run.raw.slice(end, start);
    const origin = sectionOrigin(run.origin, side, run.raw.length, first, last, shift);
    end = next;
    return [key, { before, run: { ...run, id: index === 0 ? run.id : newId(), before: null,
      origin, raw: run.raw.slice(start, next) } }];
  }));
}

function importedOffsets(run: TokenRun, side: Polarity): Array<number | undefined> | undefined {
  const origin = run.origin;
  if (origin.kind !== "import" || origin.source !== "workflow" || origin.workflowId !== PRODUCTION_WORKFLOW_ID ||
      origin.nodeId !== PRODUCTION_PROMPT_NODE_ID || origin.field !== side || origin.originalRange?.start !== 0 ||
      origin.originalRange.end !== portraitSource[side].length) return;
  let end = 0;
  const starts: Array<number | undefined> = [];
  for (const item of run.items) {
    const source = item.origin;
    if (source.kind !== "import" || source.source !== origin.source || source.workflowId !== origin.workflowId ||
        source.nodeId !== origin.nodeId || source.field !== origin.field) return;
    const range = source.originalRange;
    if (range && (range.start < end || range.end - range.start !== item.raw.length || range.end > origin.originalRange.end)) return;
    if (range) end = range.end;
    starts.push(range?.start);
  }
  return starts;
}

function splitTokens(run: TokenRun, frozen: FrozenPromptDocument, side: Polarity, shift?: number): SectionParts | undefined {
  const ranges = portions(side);
  const offsets = shift === undefined ? importedOffsets(run, side)
    : frozen.sourceMap[side].filter((segment) => segment.part === "raw" && segment.owner.kind === "item")
      .map((segment) => segment.start);
  if (!offsets || offsets.length !== run.items.length) return undefined;
  const indices = ranges.map(({ range: [start] }) => offsets.indexOf(shifted(start, shift ?? 0)));
  if (indices[0] !== 0 || indices.some((index, position) => index < 0 || (position > 0 && index <= (indices[position - 1] ?? -1)))) {
    return undefined;
  }
  const entries: Array<[string, SectionPart]> = [];
  for (let index = 0; index < ranges.length; index++) {
    const portion = ranges[index];
    const start = indices[index];
    if (!portion || start === undefined) return undefined;
    const { key, range: [first, last] } = portion;
    const end = indices[index + 1] ?? run.items.length;
    const [head, ...tail] = run.items.slice(start, end);
    if (!head) return undefined;
    entries.push([key, {
      before: start === 0 ? null : head.before ?? run.separator,
      run: { ...run, id: start === 0 ? run.id : newId(), before: null,
        origin: sectionOrigin(run.origin, side, frozen[side].length, first, last, shift), prefix: start === 0 ? run.prefix : "",
        suffix: end === run.items.length ? run.suffix : "", items: [start === 0 ? head : { ...head, before: null }, ...tail] },
    }]);
  }
  return new Map(entries);
}

export async function preparePromptOrganization(store: DocumentStore, preset: PromptOrganizationPreset): Promise<Preparation> {
  const { frozen, binding } = store.session;
  let proposed: { document: PromptDocument; titles: string[] } | undefined;
  if (preset === "empty") {
    proposed = appendEmptyGroups(frozen.document);
    if (!proposed) return { ok: false, message: "当前作品已有这些用途分区。" };
  } else {
    const [block] = frozen.document.blocks;
    const group = block?.kind === "local" ? block.content.groups[0] : undefined;
    if (frozen.document.blocks.length !== 1 || block?.kind !== "local" || block.content.groups.length !== 1 ||
        block.locked || !block.enabled || block.slot !== null || block.label !== "导入文本" ||
        !group || group.title !== "导入文本" || group.locked || !group.enabled || group.categories.length ||
        !same(group.scope, { key: "work", label: "作品" })) {
      return { ok: false, message: "请从一组可编辑的本地导入文本开始，或为当前作品添加空白分区。" };
    }
    const sides = await Promise.all(polarities.map(async (side): Promise<SectionParts | undefined> => {
      const run = plainImportLane(group.lanes[side]);
      if (!run) return undefined;
      const shift = await authoredShift(frozen[side], side);
      if (run.kind === "tokens") return splitTokens(run, frozen, side, shift);
      if (shift !== undefined) return splitOpaque(run, side, shift);
      return undefined;
    }));
    const [positive, negative] = sides;
    if (!positive || !negative) return { ok: false, message: "当前提示词的分区位置与人像预设不匹配。可以添加空白分区后手动整理。" };
    const parts: Pair<SectionParts> = { positive, negative };
    const groups = v4Portrait.map((purpose) => {
      const next = createPresetGroup(purpose.key, purpose.title);
      for (const side of polarities) {
        const part = parts[side].get(purpose.key);
        if (!part) continue;
        next.before[side] = part.before;
        next.lanes[side] = { ...group.lanes[side], runs: [part.run] };
      }
      return next;
    });
    proposed = {
      document: { ...frozen.document, blocks: [{ ...block, label: "用途分区", content: { ...block.content, groups } }] },
      titles: groups.map((group) => group.title),
    };
  }

  const snapshot = freezeDocument(proposed.document, { freezeId: newId(), createdAt: new Date().toISOString() });
  if (snapshot.positive !== frozen.positive || snapshot.negative !== frozen.negative) {
    return { ok: false, message: "当前分区会改变发送给 ComfyUI 的文本。请选择空白分区后手动整理。" };
  }
  return { ok: true, plan: { binding: { ...binding }, sourceFreezeId: frozen.freezeId, groupTitles: proposed.titles, snapshot } };
}

export function applyPromptOrganization(store: DocumentStore, plan: PreparedPromptOrganization): EditResult {
  const { binding, frozen } = store.session;
  if (!same(binding, plan.binding) || frozen.freezeId !== plan.sourceFreezeId || plan.snapshot.document.id !== frozen.document.id ||
      plan.snapshot.positive !== frozen.positive || plan.snapshot.negative !== frozen.negative) {
    return { ok: false, reason: { code: "INVALID_DOCUMENT", message: "作品已变动，请重新预览用途分区。", targets: [] } };
  }
  return store.restoreSnapshot(plan.snapshot);
}
