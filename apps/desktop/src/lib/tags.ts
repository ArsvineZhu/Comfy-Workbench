export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replaceAll("_", " ");
}

export function splitTags(raw: string, normalize = false): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((part) => (normalize ? normalizeTag(part) : part.trim()))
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
