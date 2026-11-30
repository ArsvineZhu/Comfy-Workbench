import { isBoundary } from "../document/raw";
import type { TextAreaProjection, TextRange } from "../document/types";

export function projectTextarea(raw: string): TextAreaProjection {
  const values: string[] = [];
  const rawBoundaries: number[] = [0];
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index] ?? "";
    if (char === "\r") {
      if (raw[index + 1] === "\n") index++;
      values.push("\n");
    } else values.push(char);
    rawBoundaries.push(index + 1);
  }
  return { value: values.join(""), rawBoundaries };
}

export function spliceProjectedText(raw: string, displayRange: TextRange, replacementRaw: string): string {
  const { rawBoundaries } = projectTextarea(raw);
  const from = rawBoundaries[displayRange.start];
  const until = rawBoundaries[displayRange.end];
  if (from === undefined || until === undefined || from > until || !isBoundary(raw, from) || !isBoundary(raw, until)) {
    throw new RangeError("原文选区无效。");
  }
  return raw.slice(0, from) + replacementRaw + raw.slice(until);
}

export function inputChange(raw: string, display: string, before: TextRange): { range: TextRange; text: string } | null {
  const previous = projectTextarea(raw).value;
  if (previous === display) return null;
  let start = 0;
  const limit = Math.min(before.start, previous.length, display.length);
  while (start < limit && previous[start] === display[start]) start++;
  while (start > 0 && (!isBoundary(previous, start) || !isBoundary(display, start))) start--;
  let removed = previous.length;
  let added = display.length;
  while (removed > Math.max(start, before.end) && added > start && previous[removed - 1] === display[added - 1]) {
    removed--;
    added--;
  }
  while (!isBoundary(previous, removed) || !isBoundary(display, added)) {
    removed++;
    added++;
  }
  return { range: { start, end: removed }, text: display.slice(start, added) };
}

export function preferredLineBreak(raw: string): string {
  for (let index = 0; index < raw.length; index++) {
    if (raw[index] === "\r") return raw[index + 1] === "\n" ? "\r\n" : "\r";
    if (raw[index] === "\n") return "\n";
  }
  return "\n";
}
