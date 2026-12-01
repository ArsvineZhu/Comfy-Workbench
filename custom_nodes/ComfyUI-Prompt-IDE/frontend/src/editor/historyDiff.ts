import { resolveNode } from "../document/model";
import type { FrozenPromptDocument, NodeLocator, Polarity } from "../document/types";

interface PromptDiffEntry {
  owner: NodeLocator;
  text: string;
  title?: string;
}

export interface PolarityDiff {
  side: Polarity;
  label: string;
  added: PromptDiffEntry[];
  removed: PromptDiffEntry[];
}

const SIDES: ReadonlyArray<{ side: Polarity; label: string }> = [
  { side: "positive", label: "正面" },
  { side: "negative", label: "负面" },
];

function extractRawRows(freeze: FrozenPromptDocument, side: Polarity): PromptDiffEntry[] {
  return freeze.sourceMap[side]
    .filter(({ part }) => part === "raw")
    .map(({ owner, start, end }) => ({
      owner,
      text: freeze[side].slice(start, end),
      title: resolveNode(freeze.document, owner)?.group?.title,
    }));
}

function unmatchedRows(first: PromptDiffEntry[], second: PromptDiffEntry[]): PromptDiffEntry[] {
  const available = new Set(second.keys());
  return first.filter((row) => {
    const rowOwner = JSON.stringify(row.owner);
    const index = second.findIndex(
      (entry, candidate) => available.has(candidate) && row.text === entry.text && rowOwner === JSON.stringify(entry.owner),
    );
    if (index < 0) return true;
    available.delete(index);
    return false;
  });
}

export function diffFrozenPrompts(
  before: FrozenPromptDocument | null | undefined,
  current: FrozenPromptDocument,
): PolarityDiff[] {
  return SIDES.map(({ side, label }) => {
    if (!before) return { side, label, added: [], removed: [] };
    const previous = extractRawRows(before, side);
    const active = extractRawRows(current, side);
    return {
      side,
      label,
      added: unmatchedRows(active, previous),
      removed: unmatchedRows(previous, active),
    };
  });
}
