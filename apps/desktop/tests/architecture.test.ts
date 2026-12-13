import { describe, expect, it } from "vitest";

const SRC_MODULES = import.meta.glob("../src/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const TEST_MODULES = import.meta.glob("./**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const DESKTOP_CSS_FILES = import.meta.glob("../src/**/*.css");
const DESKTOP_SRC_TEST_FILES = import.meta.glob("../src/**/*.test.{ts,tsx}");
const CLIENT_SRC_TEST_FILES = import.meta.glob("../../../packages/client/src/**/*.test.{ts,tsx}");

function normalizeSrcPath(rawKey: string): string {
  return rawKey.replace(/^\.\.\/src\//, "");
}

function normalizeTestPath(rawKey: string): string {
  return rawKey.replace(/^\.\//, "tests/");
}

function extractImports(content: string): string[] {
  const specs: string[] = [];
  const re = /(?:from|import)\s+["']([^"']+)["']/g;
  for (const match of content.matchAll(re)) {
    const spec = match[1];
    if (spec) {
      specs.push(spec);
    }
  }
  return specs;
}

function joinPosix(baseDir: string, relativeSpec: string): string {
  const stack = baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const seg of relativeSpec.split("/")) {
    if (!seg || seg === ".") {
      continue;
    }
    if (seg === "..") {
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/");
}

function resolveImportToFile(
  fromRel: string,
  spec: string,
  allPaths: ReadonlySet<string>,
): string | null {
  let candidateBase: string | null = null;
  if (spec.startsWith("@/")) {
    candidateBase = spec.slice(2);
  } else if (spec.startsWith(".")) {
    const slashIdx = fromRel.lastIndexOf("/");
    const dir = slashIdx >= 0 ? fromRel.slice(0, slashIdx) : "";
    candidateBase = joinPosix(dir, spec);
  }
  if (!candidateBase) {
    return null;
  }
  const variants = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}/index.ts`,
    `${candidateBase}/index.tsx`,
  ];
  for (const candidate of variants) {
    if (allPaths.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

describe("frontend architecture boundaries", () => {
  const prodEntries = Object.entries(SRC_MODULES)
    .map(([key, content]) => ({ rel: normalizeSrcPath(key), content }))
    .filter((entry) => !/\.test\.(ts|tsx)$/.test(entry.rel));
  const testEntries = Object.entries(TEST_MODULES).map(([key, content]) => ({
    rel: normalizeTestPath(key),
    content,
  }));
  const allSrcPaths = new Set(prodEntries.map((e) => e.rel));

  it("forbids .test.{ts,tsx} files inside apps/desktop/src/ and packages/client/src/", () => {
    const desktopTests = Object.keys(DESKTOP_SRC_TEST_FILES).map(normalizeSrcPath);
    const clientTests = Object.keys(CLIENT_SRC_TEST_FILES).map((k) =>
      k.replace(/^\.\.\/\.\.\/\.\.\/packages\/client\/src\//, ""),
    );
    expect(desktopTests).toEqual([]);
    expect(clientTests).toEqual([]);
  });

  it("forbids .css files outside apps/desktop/src/styles/", () => {
    const strayCss = Object.keys(DESKTOP_CSS_FILES)
      .map(normalizeSrcPath)
      .filter((rel) => !rel.startsWith("styles/"));
    expect(strayCss).toEqual([]);
  });

  it("centralizes all raw fetch() calls inside src/api/http.ts", () => {
    const offenders = prodEntries
      .filter((entry) => entry.rel !== "api/http.ts" && /\bfetch\s*\(/.test(entry.content))
      .map((entry) => entry.rel);
    expect(offenders).toEqual([]);
  });

  it("centralizes localStorage/sessionStorage access inside src/lib/storage.ts", () => {
    const offenders = prodEntries
      .filter((entry) => entry.rel !== "lib/storage.ts" && /\b(?:localStorage|sessionStorage)\b/.test(entry.content))
      .map((entry) => entry.rel);
    expect(offenders).toEqual([]);
  });

  it("forbids importing config/settings.json directly into frontend sources", () => {
    const offenders = prodEntries
      .filter((entry) => /config\/settings\.json|settings\.json/.test(entry.content))
      .map((entry) => entry.rel);
    expect(offenders).toEqual([]);
  });

  it("forbids @ts-ignore, @ts-expect-error, and `as any` across src/ and tests/", () => {
    const forbidden = /@ts-ignore|@ts-expect-error|\bas\s+any\b/;
    const offenders = [...prodEntries, ...testEntries]
      .filter((entry) => entry.rel !== "tests/architecture.test.ts" && forbidden.test(entry.content))
      .map((entry) => entry.rel);
    expect(offenders).toEqual([]);
  });

  it("prevents src/components/ from importing src/views/", () => {
    const offenders: string[] = [];
    for (const entry of prodEntries) {
      if (!entry.rel.startsWith("components/")) {
        continue;
      }
      for (const spec of extractImports(entry.content)) {
        const target = resolveImportToFile(entry.rel, spec, allSrcPaths);
        if (target?.startsWith("views/")) {
          offenders.push(`${entry.rel} -> ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("prevents src/api/, src/components/, and src/hooks/ from importing src/studio/", () => {
    const offenders: string[] = [];
    for (const entry of prodEntries) {
      if (
        !entry.rel.startsWith("api/") &&
        !entry.rel.startsWith("components/") &&
        !entry.rel.startsWith("hooks/")
      ) {
        continue;
      }
      for (const spec of extractImports(entry.content)) {
        const target = resolveImportToFile(entry.rel, spec, allSrcPaths);
        if (target?.startsWith("studio/")) {
          offenders.push(`${entry.rel} -> ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("has zero circular module imports across production files", () => {
    const graph = new Map<string, string[]>();
    for (const entry of prodEntries) {
      const targets = extractImports(entry.content)
        .map((spec) => resolveImportToFile(entry.rel, spec, allSrcPaths))
        .filter((t): t is string => t !== null);
      graph.set(entry.rel, targets);
    }

    const visited = new Set<string>();
    const stack = new Set<string>();
    const cycles: string[] = [];

    const visit = (node: string, trail: string[]) => {
      visited.add(node);
      stack.add(node);
      for (const next of graph.get(node) ?? []) {
        if (stack.has(next)) {
          const idx = trail.indexOf(next);
          cycles.push([...trail.slice(idx), next].join(" -> "));
        } else if (!visited.has(next)) {
          visit(next, [...trail, next]);
        }
      }
      stack.delete(node);
    };

    for (const node of graph.keys()) {
      if (!visited.has(node)) {
        visit(node, [node]);
      }
    }
    expect(cycles).toEqual([]);
  });
});
