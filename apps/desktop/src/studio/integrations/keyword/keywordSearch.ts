import { toCanonicalTagKey, toDisplayTag } from "@/lib/tagNormalize";
import type { TagCategory } from "@/studio/contracts/intelligence";
import type { KeywordEntry, KeywordRequest, TagCandidate } from "./keywordTypes";
import { boundedEditDistance } from "./spellcheck";

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const PUNCT_SPLIT_RE = /[()[\]{},:/\\-]+/;
const FALLBACK_SCAN_LIMIT = 40_000;

interface IndexedRecord {
  entry: KeywordEntry;
  normSpace: string;
  canonicalLower: string;
  zh: string;
  aliasesNorm: string[];
  haystack: string;
  pop: number;
  catBoost: number;
  words?: string[];
  aliasWords?: string[][];
}

function normalizeField(value: string): string {
  return toDisplayTag(value);
}

function splitWords(normSpace: string): string[] {
  const out: string[] = [];
  const parts = normSpace.split(" ");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) {
      continue;
    }
    out.push(part);
    if (PUNCT_SPLIT_RE.test(part)) {
      const subs = part.split(PUNCT_SPLIT_RE);
      for (let j = 0; j < subs.length; j += 1) {
        const sub = subs[j];
        if (sub && sub !== part) {
          out.push(sub);
        }
      }
    }
  }
  return out;
}

function getWords(rec: IndexedRecord): string[] {
  if (!rec.words) {
    rec.words = splitWords(rec.normSpace);
  }
  return rec.words;
}

function getAliasWords(rec: IndexedRecord): string[][] {
  if (!rec.aliasWords) {
    rec.aliasWords = rec.aliasesNorm.map((alias) => splitWords(alias));
  }
  return rec.aliasWords;
}

function categoryBoost(category: TagCategory): number {
  if (category === "General") {
    return 18;
  }
  if (category === "Character" || category === "Copyright" || category === "Meta") {
    return 4;
  }
  return 0;
}

function matchesAbbreviation(spaceWords: readonly string[], query: string, wIdx = 0, qIdx = 0): boolean {
  if (qIdx === query.length) {
    return wIdx === spaceWords.length;
  }
  if (wIdx >= spaceWords.length) {
    return false;
  }
  const word = spaceWords[wIdx] ?? "";
  const remainingWords = spaceWords.length - wIdx - 1;
  const maxTake = Math.min(word.length, query.length - qIdx - remainingWords);
  for (let take = 1; take <= maxTake; take += 1) {
    if (!word.startsWith(query.slice(qIdx, qIdx + take))) {
      break;
    }
    if (matchesAbbreviation(spaceWords, query, wIdx + 1, qIdx + take)) {
      return true;
    }
  }
  return false;
}

function scoreToken(rec: IndexedRecord, term: string, isCjk: boolean): { quality: number; aliasIdx: number } {
  if (isCjk) {
    if (rec.zh) {
      if (rec.zh === term) {
        return { quality: 4.6, aliasIdx: -1 };
      }
      if (rec.zh.startsWith(term)) {
        return { quality: 4.1, aliasIdx: -1 };
      }
      if (rec.zh.includes(term)) {
        return { quality: 3.7, aliasIdx: -1 };
      }
    }
    let bestQ = 0;
    let bestIdx = -1;
    for (let i = 0; i < rec.aliasesNorm.length; i += 1) {
      const alias = rec.aliasesNorm[i] ?? "";
      const q = alias === term ? 3.5 : alias.startsWith(term) ? 3.2 : alias.includes(term) ? 2.9 : 0;
      if (q > bestQ) {
        bestQ = q;
        bestIdx = i;
        if (bestQ >= 3.5) {
          break;
        }
      }
    }
    return { quality: bestQ, aliasIdx: bestIdx };
  }

  const words = getWords(rec);
  let canonQ = 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? "";
    if (w === term) {
      return { quality: 4.0, aliasIdx: -1 };
    }
    if (canonQ < 3.0 && w.startsWith(term)) {
      canonQ = 3.0;
    }
  }
  if (canonQ < 2.1 && term.length >= 3 && rec.normSpace.includes(term)) {
    canonQ = 2.1;
  }

  let zhQ = 0;
  if (rec.zh) {
    if (rec.zh === term) {
      zhQ = 2.9;
    } else if (rec.zh.startsWith(term)) {
      zhQ = 2.7;
    } else if (term.length >= 3 && rec.zh.includes(term)) {
      zhQ = 2.4;
    }
  }

  let aliasQ = 0;
  let bestAliasIdx = -1;
  if (canonQ < 3.3 && zhQ < 3.3 && rec.aliasesNorm.length > 0) {
    const aliasWords = getAliasWords(rec);
    for (let i = 0; i < rec.aliasesNorm.length; i += 1) {
      const aWords = aliasWords[i] ?? [];
      let q = 0;
      for (let j = 0; j < aWords.length; j += 1) {
        const aw = aWords[j] ?? "";
        if (aw === term) {
          q = 3.3;
          break;
        }
        if (q < 2.6 && aw.startsWith(term)) {
          q = 2.6;
        }
      }
      if (q < 1.7 && term.length >= 3 && (rec.aliasesNorm[i]?.includes(term) ?? false)) {
        q = 1.7;
      }
      if (q > aliasQ) {
        aliasQ = q;
        bestAliasIdx = i;
        if (aliasQ >= 3.3) {
          break;
        }
      }
    }
  }

  if (aliasQ > canonQ && aliasQ > zhQ) {
    return { quality: aliasQ, aliasIdx: bestAliasIdx };
  }
  if (zhQ >= canonQ && zhQ > 0) {
    return { quality: zhQ, aliasIdx: -1 };
  }
  return { quality: canonQ, aliasIdx: -1 };
}

function tierScore(minQ: number, avgQ: number): number {
  if (minQ >= 4.0) {
    return 600;
  }
  if (minQ >= 3.5) {
    return 560;
  }
  if (minQ >= 3.0) {
    return 420 + (avgQ - 3.0) * 80;
  }
  if (minQ >= 2.5) {
    return 340 + (avgQ - 2.5) * 60;
  }
  if (minQ >= 2.0) {
    return 240;
  }
  return 160;
}

function toCandidate(entry: KeywordEntry, score: number, aliasFrom?: string): TagCandidate {
  return {
    id: `keyword:${entry.canonical}`,
    canonical: entry.canonical,
    displayText: entry.canonical,
    translation: entry.translation,
    wiki: entry.wiki,
    category: entry.category,
    count: entry.count,
    aliases: [...entry.aliases],
    ...(aliasFrom ? { aliasFrom } : {}),
    score,
  };
}

function minWordTypoDistance(spaceWords: readonly string[], term: string): number {
  const tLen = term.length;
  if (tLen < 3) {
    return -1;
  }
  const maxDist = tLen >= 7 ? 2 : 1;
  const t0 = term.charCodeAt(0);
  const t1 = term.charCodeAt(1);
  let best = maxDist + 1;
  for (let i = 0; i < spaceWords.length; i += 1) {
    const w = spaceWords[i] ?? "";
    if (!w || Math.abs(w.length - tLen) > maxDist) {
      continue;
    }
    if (w.charCodeAt(0) !== t0 && (w.length < 2 || w.charCodeAt(1) !== t1)) {
      continue;
    }
    const dist = boundedEditDistance(term, w, maxDist);
    if (dist < best) {
      best = dist;
      if (best === 1) {
        break;
      }
    }
  }
  return best <= maxDist ? best : -1;
}

function fastFallbackScore(
  rec: IndexedRecord,
  terms: readonly string[],
  termsAreCjk: readonly boolean[],
): number {
  const norm = rec.normSpace;
  if (terms.length === 1) {
    const q = terms[0]!;
    if (termsAreCjk[0] || q.length < 3) {
      return -1;
    }
    const qLen = q.length;
    const maxD = qLen >= 7 ? 2 : 1;
    const q0 = q.charCodeAt(0);
    const q1 = q.charCodeAt(1);
    let best = -1;

    if (!norm.includes(" ")) {
      if (
        Math.abs(norm.length - qLen) <= maxD &&
        (norm.charCodeAt(0) === q0 || (norm.length >= 2 && norm.charCodeAt(1) === q1))
      ) {
        const d = boundedEditDistance(q, norm, maxD);
        if (d > 0 && d <= maxD) {
          best = 120 - d * 35 + rec.pop * 25 + rec.catBoost * 0.5;
        }
      }
      return best;
    }

    if (norm.charCodeAt(0) === q0) {
      const joined = norm.replaceAll(" ", "");
      if (joined === q) {
        best = 200 + rec.pop * 30 + rec.catBoost * 0.5;
      } else if (joined.startsWith(q)) {
        best = 160 + rec.pop * 30 + rec.catBoost * 0.5;
      } else {
        const spaceWords = norm.split(" ");
        if (
          spaceWords.length >= 2 &&
          qLen >= spaceWords.length &&
          qLen <= 12 &&
          matchesAbbreviation(spaceWords, q)
        ) {
          best = 150 + rec.pop * 25 + rec.catBoost * 0.5;
        }
      }
    }

    if (best < 0 && norm.length >= qLen - maxD && (norm.includes(q[0]!) || norm.includes(q[1]!))) {
      const d = minWordTypoDistance(norm.split(" "), q);
      if (d > 0) {
        best = 120 - d * 35 + rec.pop * 25 + rec.catBoost * 0.5;
      } else if (
        qLen >= 4 &&
        norm.length >= qLen &&
        norm.length <= qLen + maxD + 4 &&
        (norm.charCodeAt(0) === q0 || (norm.length >= 2 && norm.charCodeAt(1) === q1))
      ) {
        const joined = norm.replaceAll(" ", "");
        if (Math.abs(joined.length - qLen) <= maxD) {
          const jd = boundedEditDistance(q, joined, maxD);
          if (jd > 0 && jd <= maxD) {
            best = 115 - jd * 35 + rec.pop * 25 + rec.catBoost * 0.5;
          }
        }
      }
    }
    return best;
  }

  let preHits = 0;
  for (let i = 0; i < terms.length; i += 1) {
    const t = terms[i]!;
    if (termsAreCjk[i] ? rec.zh.includes(t) : norm.includes(t)) {
      preHits += 1;
    }
  }
  if (preHits < terms.length - 1) {
    return -1;
  }

  const spaceWords = norm.split(" ");
  let totalDist = 0;
  for (let i = 0; i < terms.length; i += 1) {
    const t = terms[i]!;
    if (termsAreCjk[i]) {
      if (!rec.zh.includes(t)) {
        return -1;
      }
      continue;
    }
    let clean = false;
    for (let j = 0; j < spaceWords.length; j += 1) {
      const w = spaceWords[j] ?? "";
      if (w === t || w.startsWith(t)) {
        clean = true;
        break;
      }
    }
    if (!clean && t.length >= 3 && norm.includes(t)) {
      clean = true;
    }
    if (clean) {
      continue;
    }
    const d = minWordTypoDistance(spaceWords, t);
    if (d < 0) {
      return -1;
    }
    totalDist += d;
    if (totalDist > 2) {
      return -1;
    }
  }
  if (totalDist <= 0) {
    return -1;
  }
  return 120 - totalDist * 35 + rec.pop * 25 + rec.catBoost * 0.5;
}

export function createKeywordSearcher(entries: readonly KeywordEntry[]): (request: KeywordRequest) => TagCandidate[] {
  const records: IndexedRecord[] = entries.map((entry) => {
    const normSpace = normalizeField(entry.canonical);
    const canonicalLower = entry.canonical.trim().toLowerCase();
    const zh = normalizeField(entry.translation ?? "");
    const aliasesNorm = entry.aliases.map((alias) => normalizeField(alias)).filter(Boolean);
    const parts = [normSpace];
    if (zh) {
      parts.push(zh);
    }
    for (const alias of aliasesNorm) {
      parts.push(alias);
    }
    return {
      entry,
      normSpace,
      canonicalLower,
      zh,
      aliasesNorm,
      haystack: parts.join("\n"),
      pop: Math.log10(Math.max(0, entry.count) + 1),
      catBoost: categoryBoost(entry.category),
    };
  });

  records.sort((a, b) => {
    if (b.entry.count !== a.entry.count) {
      return b.entry.count - a.entry.count;
    }
    if (a.normSpace < b.normSpace) {
      return -1;
    }
    if (a.normSpace > b.normSpace) {
      return 1;
    }
    return 0;
  });

  return ({ query, limit = 40, categories }: KeywordRequest): TagCandidate[] => {
    const rawTrimmed = query.trim();
    if (!rawTrimmed || limit <= 0) {
      return [];
    }

    let accepted = categories?.length ? new Set(categories) : undefined;
    let effectiveRaw = rawTrimmed;
    if (!accepted && rawTrimmed.startsWith("@") && rawTrimmed.length > 1 && !/\s/.test(rawTrimmed[1] ?? "")) {
      accepted = new Set<TagCategory>(["Artist"]);
      effectiveRaw = rawTrimmed.slice(1);
    }

    const querySpace = normalizeField(effectiveRaw);
    if (!querySpace) {
      return [];
    }
    const queryKey = toCanonicalTagKey(effectiveRaw);
    const terms = querySpace.split(" ").filter(Boolean);
    if (terms.length === 0) {
      return [];
    }
    const termsAreCjk = terms.map((term) => CJK_RE.test(term));

    const scored: TagCandidate[] = [];
    const seenCanonical = new Set<string>();

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i]!;
      if (accepted && !accepted.has(rec.entry.category)) {
        continue;
      }

      let allInHaystack = true;
      for (let t = 0; t < terms.length; t += 1) {
        if (!rec.haystack.includes(terms[t]!)) {
          allInHaystack = false;
          break;
        }
      }
      if (!allInHaystack) {
        continue;
      }

      let minQ = Number.POSITIVE_INFINITY;
      let sumQ = 0;
      let matchedAliasIdx = -1;
      let ok = true;
      for (let t = 0; t < terms.length; t += 1) {
        const res = scoreToken(rec, terms[t]!, termsAreCjk[t]!);
        if (res.quality <= 0) {
          ok = false;
          break;
        }
        if (res.quality < minQ) {
          minQ = res.quality;
        }
        sumQ += res.quality;
        if (res.aliasIdx >= 0 && matchedAliasIdx < 0) {
          matchedAliasIdx = res.aliasIdx;
        }
      }
      if (!ok) {
        continue;
      }

      const exactCanonical = rec.normSpace === querySpace || rec.canonicalLower === queryKey;
      const exactZh = rec.zh.length > 0 && rec.zh === querySpace;
      const exactAliasIdx = !exactCanonical && !exactZh ? rec.aliasesNorm.indexOf(querySpace) : -1;
      const exactBonus = exactCanonical ? 1000 : exactZh ? 900 : exactAliasIdx >= 0 ? 850 : 0;
      const phraseBonus = terms.length > 1 && rec.normSpace.includes(querySpace) ? 50 : 0;
      const startsBonus = rec.normSpace.startsWith(querySpace) || rec.zh.startsWith(querySpace) ? 12 : 0;
      const lengthPenalty = Math.min(20, rec.normSpace.length * 0.25);
      const total =
        exactBonus +
        tierScore(minQ, sumQ / terms.length) +
        phraseBonus +
        startsBonus +
        rec.pop * 40 +
        rec.catBoost -
        lengthPenalty;

      const resolvedAliasIdx = exactAliasIdx >= 0 ? exactAliasIdx : !exactCanonical && !exactZh ? matchedAliasIdx : -1;
      const aliasFrom = resolvedAliasIdx >= 0 ? rec.entry.aliases[resolvedAliasIdx] : undefined;
      seenCanonical.add(rec.entry.canonical);
      scored.push(toCandidate(rec.entry, total, aliasFrom));
    }

    if (scored.length < Math.min(limit, 5)) {
      const scanCount = Math.min(records.length, FALLBACK_SCAN_LIMIT);
      for (let i = 0; i < scanCount; i += 1) {
        const rec = records[i]!;
        if ((accepted && !accepted.has(rec.entry.category)) || seenCanonical.has(rec.entry.canonical)) {
          continue;
        }
        const fallbackScore = fastFallbackScore(rec, terms, termsAreCjk);
        if (fallbackScore > 0) {
          seenCanonical.add(rec.entry.canonical);
          scored.push(toCandidate(rec.entry, fallbackScore));
        }
      }
    }

    scored.sort((a, b) => {
      const scoreDiff = (b.score ?? 0) - (a.score ?? 0);
      if (Math.abs(scoreDiff) > 1e-9) {
        return scoreDiff;
      }
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0;
    });

    return scored.slice(0, limit);
  };
}
