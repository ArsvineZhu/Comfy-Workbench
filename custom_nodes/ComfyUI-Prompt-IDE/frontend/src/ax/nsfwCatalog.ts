export interface AxNsfwCatalog {
  loaded: boolean;
  tagCount: number;
  sources: string[];
  exact: string[];
  substring: string[];
  boundary: string[];
}

export interface CompiledNsfwCatalog {
  loaded: boolean;
  tagCount: number;
  matchesText(text: string): boolean;
}

export const EMPTY_NSFW_CATALOG: AxNsfwCatalog = {
  loaded: false,
  tagCount: 0,
  sources: [],
  exact: [],
  substring: [],
  boundary: [],
};

const EMPTY_COMPILED_CATALOG: CompiledNsfwCatalog = {
  loaded: false,
  tagCount: 0,
  matchesText: () => false,
};

const WEIGHT_SUFFIX_RE = /:\s*-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;
const SINGLE_BOUNDARY_RE = /^[a-z0-9-]+$/;
const TOKEN_RE = /[a-z0-9-]+/g;
const LEAD_TOKEN_RE = /^([a-z0-9-]+)/;
const compiledCache = new WeakMap<AxNsfwCatalog, CompiledNsfwCatalog>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function normalizeTerm(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\\([()[\]])/g, "$1")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isMatchingOuterWrap(text: string): boolean {
  if (text.length < 2) return false;
  const opener = text[0];
  const closer = opener === "(" ? ")" : opener === "[" ? "]" : null;
  if (!closer || text[text.length - 1] !== closer) return false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === opener) {
      depth += 1;
    } else if (ch === closer) {
      depth -= 1;
      if (depth === 0 && i < text.length - 1) return false;
    }
  }
  return depth === 0;
}

function stripPromptWeight(normalized: string): string {
  let current = normalized.trim();
  while (isMatchingOuterWrap(current)) {
    const inner = current.slice(1, -1).trim().replace(WEIGHT_SUFFIX_RE, "").trim();
    if (!inner) break;
    current = inner;
  }
  return current;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isBoundaryCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45;
}

function containsWithBoundary(text: string, phrase: string): boolean {
  let start = 0;
  while (true) {
    const idx = text.indexOf(phrase, start);
    if (idx < 0) return false;
    const beforeOk = idx === 0 || !isBoundaryCode(text.charCodeAt(idx - 1));
    const end = idx + phrase.length;
    const afterOk = end === text.length || !isBoundaryCode(text.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    start = idx + 1;
  }
}

export function parseNsfwCatalog(raw: unknown): AxNsfwCatalog {
  if (!isRecord(raw)) return EMPTY_NSFW_CATALOG;
  const exact = stringArray(raw.exact);
  const substring = stringArray(raw.substring);
  const boundary = stringArray(raw.boundary);
  const loaded = Boolean(raw.loaded) && (exact.length > 0 || substring.length > 0 || boundary.length > 0);
  if (!loaded) return EMPTY_NSFW_CATALOG;
  const rawCount = typeof raw.tagCount === "number" && Number.isFinite(raw.tagCount) ? raw.tagCount : undefined;
  return {
    loaded: true,
    tagCount: rawCount ?? exact.length + substring.length + boundary.length,
    sources: stringArray(raw.sources),
    exact,
    substring,
    boundary,
  };
}

export function compileNsfwCatalog(catalog: AxNsfwCatalog): CompiledNsfwCatalog {
  if (!catalog.loaded) return EMPTY_COMPILED_CATALOG;
  const cached = compiledCache.get(catalog);
  if (cached) return cached;

  const exactSet = new Set(catalog.exact.map(normalizeTerm).filter(Boolean));
  const subTerms = [...new Set(catalog.substring.map(normalizeTerm).filter(Boolean))].sort((a, b) => b.length - a.length);
  const substringRe = subTerms.length ? new RegExp(subTerms.map(escapeRegExp).join("|")) : null;

  const singleBoundary = new Set<string>();
  const multiByFirst = new Map<string, string[]>();
  const otherBoundary: string[] = [];

  for (const rawTerm of catalog.boundary) {
    const term = normalizeTerm(rawTerm);
    if (!term) continue;
    if (SINGLE_BOUNDARY_RE.test(term)) {
      singleBoundary.add(term);
      continue;
    }
    const lead = LEAD_TOKEN_RE.exec(term);
    if (lead?.[1]) {
      const bucket = multiByFirst.get(lead[1]);
      if (bucket) bucket.push(term);
      else multiByFirst.set(lead[1], [term]);
    } else {
      otherBoundary.push(term);
    }
  }

  const compiled: CompiledNsfwCatalog = {
    loaded: exactSet.size > 0 || substringRe !== null || singleBoundary.size > 0 || multiByFirst.size > 0 || otherBoundary.length > 0,
    tagCount: catalog.tagCount,
    matchesText(text: string): boolean {
      if (!compiled.loaded || !text) return false;
      const norm = normalizeTerm(text);
      if (!norm) return false;
      if (exactSet.size > 0 && (exactSet.has(norm) || exactSet.has(stripPromptWeight(norm)))) return true;
      if (substringRe !== null && substringRe.test(norm)) return true;

      const tokens = norm.match(TOKEN_RE);
      if (tokens) {
        for (const tok of tokens) {
          if (singleBoundary.has(tok)) return true;
        }
        const seen = new Set<string>();
        for (const tok of tokens) {
          if (seen.has(tok)) continue;
          seen.add(tok);
          const candidates = multiByFirst.get(tok);
          if (candidates && candidates.some((phrase) => containsWithBoundary(norm, phrase))) return true;
        }
      }
      return otherBoundary.some((phrase) => containsWithBoundary(norm, phrase));
    },
  };

  compiledCache.set(catalog, compiled);
  return compiled;
}
