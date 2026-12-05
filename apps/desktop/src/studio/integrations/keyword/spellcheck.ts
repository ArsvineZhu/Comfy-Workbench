import { toCanonicalTagKey } from "@/lib/tagNormalize";

export interface SpellCandidateItem {
  key: string;
  canonical: string;
  count: number;
}

export function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) {
    return maxDist + 1;
  }
  if (m === 0) {
    return n;
  }
  if (n === 0) {
    return m;
  }

  let prevPrev = new Array<number>(n + 1).fill(maxDist + 1);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      const del = (prev[j] ?? maxDist + 1) + 1;
      const ins = (curr[j - 1] ?? maxDist + 1) + 1;
      const sub = (prev[j - 1] ?? maxDist + 1) + cost;
      let best = Math.min(del, ins, sub);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        best = Math.min(best, (prevPrev[j - 2] ?? maxDist + 1) + 1);
      }
      curr[j] = best;
      if (best < rowMin) {
        rowMin = best;
      }
    }
    if (rowMin > maxDist) {
      return maxDist + 1;
    }
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n] ?? maxDist + 1;
}

export function suggestNearestTags(
  rawQueryKey: string,
  bucketsByLength: ReadonlyMap<number, readonly SpellCandidateItem[]>,
  limit = 4,
): string[] {
  const clean = toCanonicalTagKey(rawQueryKey);
  if (clean.length < 3 || !/^[a-z0-9_()/-]+$/i.test(clean)) {
    return [];
  }
  const maxDist = clean.length >= 8 ? 3 : 2;
  const firstChar = clean[0] ?? "";
  const hits: Array<{ canonical: string; dist: number; samePrefix: boolean; count: number }> = [];

  for (let len = Math.max(2, clean.length - maxDist); len <= clean.length + maxDist; len += 1) {
    const list = bucketsByLength.get(len);
    if (!list) {
      continue;
    }
    for (const entry of list) {
      if (entry.key[0] !== firstChar && len !== clean.length) {
        continue;
      }
      const dist = boundedEditDistance(clean, entry.key, maxDist);
      if (dist <= maxDist) {
        hits.push({
          canonical: entry.canonical,
          dist,
          samePrefix: entry.key[0] === firstChar,
          count: entry.count,
        });
      }
    }
  }

  hits.sort((a, b) => {
    if (a.dist !== b.dist) {
      return a.dist - b.dist;
    }
    if (a.samePrefix !== b.samePrefix) {
      return a.samePrefix ? -1 : 1;
    }
    return b.count - a.count;
  });

  const out: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (!seen.has(hit.canonical)) {
      seen.add(hit.canonical);
      out.push(hit.canonical);
      if (out.length >= limit) {
        break;
      }
    }
  }
  return out;
}
