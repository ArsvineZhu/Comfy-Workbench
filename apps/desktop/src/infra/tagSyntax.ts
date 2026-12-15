const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
};
const CLOSE_DELIMITERS = new Set<string>([")", "]", "}", ">"]);
const WEIGHT_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

interface ParsedTagWeight {
  readonly text: string;
  readonly weight: number | null;
}

export function parseTagWeight(raw: string): ParsedTagWeight {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return { text: trimmed, weight: null };
  let depth = 0;
  let topColonIndex = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < trimmed.length - 1) return { text: trimmed, weight: null };
    } else if (depth === 1 && ch === ":") {
      topColonIndex = i;
    }
  }
  if (depth !== 0 || topColonIndex <= 1) return { text: trimmed, weight: null };
  const tagText = trimmed.slice(1, topColonIndex).trim();
  const weightText = trimmed.slice(topColonIndex + 1, -1).trim();
  if (!tagText || tagText.toLowerCase() === "rating" || !WEIGHT_NUMBER_RE.test(weightText)) {
    return { text: trimmed, weight: null };
  }
  const numeric = Number(weightText);
  if (!Number.isFinite(numeric)) return { text: trimmed, weight: null };
  return { text: tagText, weight: numeric };
}

export function canonicalTagName(raw: string): string {
  return parseTagWeight(raw)
    .text.trim()
    .replace(/\\([()[\]{}])/g, "$1")
    .toLowerCase()
    .replace(/\s+/g, "_");
}

export function formatWeightedTag(raw: string, weight: number | null): string {
  const { text } = parseTagWeight(raw);
  if (!text) return "";
  if (weight === null || !Number.isFinite(weight) || Math.abs(weight - 1) < 0.005) return text;
  const clamped = Math.max(0.1, Math.min(3.0, Math.round(weight * 100) / 100));
  return `(${text}:${clamped.toFixed(2)})`;
}

export function splitCommaTags(input: string): string[] {
  const result: string[] = [];
  const stack: string[] = [];
  let quote: string | null = null;
  let segmentStart = 0;
  const commit = (end: number) => {
    const piece = input.slice(segmentStart, end).trim();
    if (piece) result.push(piece);
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      continue;
    }
    const closing = OPEN_TO_CLOSE[ch];
    if (closing) {
      stack.push(closing);
      continue;
    }
    if (CLOSE_DELIMITERS.has(ch) && stack[stack.length - 1] === ch) {
      stack.pop();
      continue;
    }
    if (stack.length === 0 && (ch === "," || ch === "，" || ch === "\n" || ch === ";")) {
      commit(i);
      segmentStart = i + 1;
    }
  }
  commit(input.length);
  return result;
}

export function diffPromptTags(
  previousPrompt: string,
  currentPrompt: string,
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const prevList = splitCommaTags(previousPrompt);
  const curList = splitCommaTags(currentPrompt);
  const prevSet = new Set(prevList.map((s) => s.toLowerCase()));
  const curSet = new Set(curList.map((s) => s.toLowerCase()));
  return {
    added: curList.filter((tag) => !prevSet.has(tag.toLowerCase())),
    removed: prevList.filter((tag) => !curSet.has(tag.toLowerCase())),
  };
}
