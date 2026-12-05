import { toCanonicalTagKey } from "@/lib/tagNormalize";

const OPEN_TO_CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
const CLOSE_SET = new Set(Object.values(OPEN_TO_CLOSE));
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export function normalizeTokenKey(raw: string): string {
  return toCanonicalTagKey(stripWeightFromRaw(raw));
}

interface ParsedWeight {
  text: string;
  weight: number | null;
}

export function parseWeightFromRaw(raw: string): ParsedWeight {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    return { text: trimmed, weight: null };
  }
  let depth = 0;
  let lastTopColon = -1;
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
      if (depth === 0 && i < trimmed.length - 1) {
        return { text: trimmed, weight: null };
      }
    } else if (depth === 1 && ch === ":") {
      lastTopColon = i;
    }
  }
  if (depth !== 0 || lastTopColon <= 1) {
    return { text: trimmed, weight: null };
  }
  const weightStr = trimmed.slice(lastTopColon + 1, -1).trim();
  if (!DECIMAL_RE.test(weightStr)) {
    return { text: trimmed, weight: null };
  }
  const num = Number(weightStr);
  if (!Number.isFinite(num)) {
    return { text: trimmed, weight: null };
  }
  return { text: trimmed.slice(1, lastTopColon).trim(), weight: num };
}

export function stripWeightFromRaw(raw: string): string {
  return parseWeightFromRaw(raw).text;
}

export function applyWeightToRaw(raw: string, weight: number | null): string {
  const { text } = parseWeightFromRaw(raw);
  if (!text) {
    return "";
  }
  if (weight === null || !Number.isFinite(weight) || Math.abs(weight - 1) < 0.001) {
    return text;
  }
  const clamped = Math.max(0.1, Math.min(3.0, Math.round(weight * 100) / 100));
  const formatted = Number.isInteger(clamped) ? clamped.toFixed(1) : String(clamped);
  return `(${text}:${formatted})`;
}

export function hasBalancedDelimiters(text: string): boolean {
  const stack: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    const expectedClose = OPEN_TO_CLOSE[ch];
    if (expectedClose) {
      stack.push(expectedClose);
    } else if (CLOSE_SET.has(ch)) {
      if (stack.pop() !== ch) {
        return false;
      }
    }
  }
  return stack.length === 0;
}

export function splitRawPrompt(input: string): string[] {
  const tokens: string[] = [];
  const stack: string[] = [];
  let quote: string | null = null;
  let start = 0;

  const pushSlice = (end: number) => {
    const piece = input.slice(start, end).trim();
    if (piece) {
      tokens.push(piece);
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || (ch === "'" && (i === 0 || !/[A-Za-z0-9_]/.test(input[i - 1] ?? "")))) {
      quote = ch;
      continue;
    }
    const closingForOpen = OPEN_TO_CLOSE[ch];
    if (closingForOpen) {
      stack.push(closingForOpen);
      continue;
    }
    if (CLOSE_SET.has(ch) && stack.at(-1) === ch) {
      stack.pop();
      continue;
    }
    if (stack.length === 0 && (ch === "," || ch === "，" || ch === "\n" || ch === ";")) {
      pushSlice(i);
      start = i + 1;
    }
  }
  pushSlice(input.length);
  return tokens;
}
