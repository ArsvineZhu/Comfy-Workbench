import type { DocumentDiagnostic, PartitionOptions, PartitionPreview, TextRange, WeightInspection } from "./types";

const brackets: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
const closing = new Set(Object.values(brackets));
const letterOrDigit = /[\p{L}\p{N}]/u;
const clipNumber = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
export const defaultPromptSeparators = [",", ";"] as const;

interface OpenDelimiter {
  index: number;
  closing: string;
  lastColon: number;
}

export interface PromptSyntaxIssue {
  code: Extract<DocumentDiagnostic["code"],
    "UNMATCHED_DELIMITER" | "MISMATCHED_DELIMITER" | "POSSIBLE_LITERAL_PARENTHESIS" | "OPAQUE_SYNTAX">;
  severity: DocumentDiagnostic["severity"];
  message: string;
  range: TextRange;
  related?: number;
}

interface ScanOptions {
  atTop?: (char: string, index: number) => number | void;
  matched?: (opening: OpenDelimiter, closingIndex: number) => void;
  issue?: (issue: PromptSyntaxIssue) => void;
  comfyParentheses?: boolean;
}

export function isBoundary(raw: string, index: number): boolean {
  if (!Number.isSafeInteger(index) || index < 0 || index > raw.length) return false;
  if (index === 0 || index === raw.length) return true;
  const left = raw.charCodeAt(index - 1);
  const right = raw.charCodeAt(index);
  return !(left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

export function validRange(raw: string, range: TextRange): boolean {
  return range.start <= range.end && isBoundary(raw, range.start) && isBoundary(raw, range.end);
}

function opensQuote(raw: string, index: number): boolean {
  if (raw[index] !== "'") return raw[index] === '"';
  const previous = raw[index - 1] ?? "";
  return previous !== "_" && !letterOrDigit.test(previous);
}

function scanPrompt(raw: string, options: ScanOptions = {}): PromptSyntaxIssue | undefined {
  const stack: OpenDelimiter[] = [];
  let quote: { char: string; index: number } | undefined;
  let firstIssue: PromptSyntaxIssue | undefined;
  function report(code: PromptSyntaxIssue["code"], index: number, message: string, related?: number) {
    const issue: PromptSyntaxIssue = { code, message, severity: "warning", range: { start: index, end: index + 1 }, related };
    firstIssue ??= issue;
    options.issue?.(issue);
  }
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index] ?? "";
    if (char === "\\") {
      if (index + 1 === raw.length) report("OPAQUE_SYNTAX", index, "反斜杠后缺少字符。");
      // CLIP replaces \( and \) before parsing, even after another backslash.
      if (options.comfyParentheses && raw[index + 1] === "\\" && (raw[index + 2] === "(" || raw[index + 2] === ")")) continue;
      index++;
      continue;
    }
    if (quote) {
      if (char === quote.char) {
        quote = undefined;
        continue;
      }
      // Quotes protect split boundaries, but CLIP still interprets bare round parentheses within them.
      if (!options.comfyParentheses || (char !== "(" && char !== ")")) continue;
    } else if (opensQuote(raw, index)) {
      quote = { char, index };
      continue;
    }
    const closingBracket = Object.hasOwn(brackets, char) ? brackets[char] : undefined;
    if (closingBracket) {
      stack.push({ index, closing: closingBracket, lastColon: -1 });
      continue;
    }
    const opening = stack.at(-1);
    if (closing.has(char)) {
      if (!opening) {
        report("UNMATCHED_DELIMITER", index, `「${char}」没有配对的左括号。`);
      } else if (opening.closing === char) {
        stack.pop();
        options.matched?.(opening, index);
      } else {
        report("MISMATCHED_DELIMITER", index,
          `「${raw[opening.index]}」需要「${opening.closing}」闭合，此处写成了「${char}」。`, opening.index);
        const ancestor = stack.findLastIndex(({ closing }) => closing === char);
        stack.length = ancestor < 0 ? stack.length - 1 : ancestor;
      }
      continue;
    }
    if (opening) {
      if (char === ":") opening.lastColon = index;
    } else {
      index += options.atTop?.(char, index) ?? 0;
    }
  }
  if (quote) report("UNMATCHED_DELIMITER", quote.index, `引号「${quote.char}」尚未闭合。`);
  for (const opening of stack) {
    report("UNMATCHED_DELIMITER", opening.index, `「${raw[opening.index]}」缺少配对的「${opening.closing}」。`);
  }
  return firstIssue;
}

function looksLikeTagSuffix(raw: string, openIndex: number): boolean {
  if (raw[openIndex - 1] !== "_") return false;
  let cursor = openIndex - 2;
  while (raw[cursor] === "_" || raw[cursor] === "-") cursor--;
  return letterOrDigit.test(raw[cursor] ?? "");
}

export function inspectPromptSyntax(raw: string): PromptSyntaxIssue[] {
  const issues: PromptSyntaxIssue[] = [];
  scanPrompt(raw, {
    comfyParentheses: true,
    issue: (issue) => issues.push(issue),
    matched(opening, end) {
      if (opening.closing !== ")" || !looksLikeTagSuffix(raw, opening.index)) return;
      if (opening.lastColon > opening.index && clipNumber.test(raw.slice(opening.lastColon + 1, end).trim())) return;
      issues.push({
        code: "POSSIBLE_LITERAL_PARENTHESIS", severity: "info",
        message: "如果圆括号属于标签名，请写成 \\(…\\)，让 ComfyUI 保留字面括号。",
        range: { start: opening.index, end: end + 1 },
      });
    },
  });
  return issues.sort((left, right) => left.range.start - right.range.start);
}

function isSpace(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

export function previewPartition(raw: string, options?: PartitionOptions): PartitionPreview {
  const selected = new Set<string>(options?.separators ?? defaultPromptSeparators);
  const bodies: TextRange[] = [];
  let start = 0;
  function addBody(end: number) {
    while (start < end && isSpace(raw[start] ?? "")) start++;
    while (end > start && isSpace(raw[end - 1] ?? "")) end--;
    if (start < end) bodies.push({ start, end });
  }
  const issue = scanPrompt(raw, {
    atTop(char, index) {
      const newline = char === "\r" || char === "\n";
      if (!selected.has(newline ? "newline" : char)) return;
      addBody(index);
      const skip = char === "\r" && raw[index + 1] === "\n" ? 1 : 0;
      start = index + 1 + skip;
      return skip;
    },
  });
  if (issue) return { kind: "opaque", reason: issue.message };
  addBody(raw.length);
  return partitionSelection(raw, bodies);
}

export function partitionSelection(raw: string, ranges: TextRange[]): PartitionPreview {
  const bodies = [...ranges].sort((left, right) => left.start - right.start);
  const firstBody = bodies[0];
  if (!firstBody) return { kind: "opaque", reason: "没有可拆分的文字。" };
  if (bodies.some((range, index) => {
    const previous = index > 0 ? bodies[index - 1] : undefined;
    return !validRange(raw, range) || range.start === range.end || (previous !== undefined && range.start < previous.end);
  })) {
    return { kind: "opaque", reason: "请标记有效且互不重叠的词条选区。" };
  }
  const prefix = { start: 0, end: firstBody.start };
  let end = prefix.end;
  const items = bodies.map((range) => {
    const before = { start: end, end: range.start };
    end = range.end;
    return { before, raw: { start: range.start, end: range.end }, interpretation: { kind: "opaque" } as const };
  });
  const last = bodies.at(-1)!;
  return { kind: "partition", partition: {
    sourceRaw: raw, prefix, items, suffix: { start: last.end, end: raw.length },
  } };
}

export function decimalWeight(input: string): number | null {
  if (!/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(input)) return null;
  const number = Number(input);
  return Number.isFinite(number) ? number : null;
}

export function inspectWeight(raw: string): WeightInspection {
  let start = 0;
  let end = raw.length;
  while (start < end && isSpace(raw[start] ?? "")) start++;
  while (start < end && isSpace(raw[end - 1] ?? "")) end--;
  if (raw[start] !== "(" || raw[end - 1] !== ")") {
    return scanPrompt(raw) ? { kind: "opaque" } : { kind: "unweighted" };
  }
  const inner = raw.slice(start + 1, end - 1);
  let colon = -1;
  if (scanPrompt(inner, { atTop(char, index) { if (char === ":") colon = index; } })) return { kind: "opaque" };
  if (colon < 1) return { kind: "unweighted" };
  const value = inner.slice(colon + 1);
  const numericValue = decimalWeight(value);
  if (numericValue === null) return { kind: "opaque" };
  return {
    kind: "outer-weight", value, numericValue,
    numberRange: { start: start + 2 + colon, end: end - 1 },
    contentRange: { start: start + 1, end: start + 1 + colon },
  };
}

export function replaceOuterWeight(
  raw: string, inspection: Extract<WeightInspection, { kind: "outer-weight" }>, value: string | null,
): string {
  if (value !== null && decimalWeight(value) === inspection.numericValue) return raw;
  const { contentRange, numberRange } = inspection;
  return value === null
    ? raw.slice(0, contentRange.start - 1) + raw.slice(contentRange.start, contentRange.end) + raw.slice(numberRange.end + 1)
    : raw.slice(0, numberRange.start) + value + raw.slice(numberRange.end);
}
