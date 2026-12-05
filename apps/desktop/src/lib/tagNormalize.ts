function unescapeParens(value: string): string {
  return value.replaceAll("\\(", "(").replaceAll("\\)", ")");
}

export function toCanonicalTagKey(raw: string): string {
  return unescapeParens(raw.trim().toLowerCase()).replace(/[\s_]+/gu, "_").replace(/^_+|_+$/gu, "");
}

export function toDisplayTag(raw: string): string {
  return unescapeParens(raw.trim().toLowerCase()).replaceAll("_", " ").replace(/\s+/gu, " ").trim();
}

export function splitTags(raw: string, normalize = false): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((part) => (normalize ? toDisplayTag(part) : part.trim()))
    .filter(Boolean);
}

export function mergeUniqueTags(existing: string[], additions: string[]): string[] {
  const seen = new Set(existing);
  const next = [...existing];
  for (const tag of additions) {
    if (!seen.has(tag)) {
      seen.add(tag);
      next.push(tag);
    }
  }
  return next;
}

export function diffTagLists(previousRaw: string, currentRaw: string): { added: string[]; removed: string[] } {
  const prevTags = splitTags(previousRaw, true);
  const currTags = splitTags(currentRaw, true);
  const prevSet = new Set(prevTags);
  const currSet = new Set(currTags);
  const added = [...currSet].filter((tag) => !prevSet.has(tag));
  const removed = [...prevSet].filter((tag) => !currSet.has(tag));
  return { added, removed };
}

export function formatTagCount(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (count >= 10_000) {
    return `${Math.round(count / 1000)}k`;
  }
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(count);
}
