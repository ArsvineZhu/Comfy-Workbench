import { describe, expect, it } from "vitest";

const RAW_MODULES = import.meta.glob("./**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

function normalizeModulePath(rawKey: string): string {
  return rawKey.replace(/^\.\//, "");
}

function isTestFile(relPath: string): boolean {
  return /\.test\.(ts|tsx)$/.test(relPath);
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
  const entries = Object.entries(RAW_MODULES).map(([key, content]) => ({
    rel: normalizeModulePath(key),
    content,
  }));
  const allPaths = new Set(entries.map((e) => e.rel));
  const prodEntries = entries.filter((e) => !isTestFile(e.rel));

  it("loads source files for architectural checks", () => {
    expect(prodEntries.length).toBeGreaterThan(20);
  });

  it("centralizes all raw fetch() calls inside src/api/http.ts", () => {
    const offenders = prodEntries
      .filter((entry) => entry.rel !== "api/http.ts" && /\bfetch\s*\(/.test(entry.content))
      .map((entry) => entry.rel);
    expect(offenders).toEqual([]);
  });

  it("forbids @ts-ignore, @ts-expect-error, and `as any` across src/", () => {
    const forbidden = /@ts-ignore|@ts-expect-error|\bas\s+any\b/;
    const offenders = entries
      .filter((entry) => entry.rel !== "architecture.test.ts" && forbidden.test(entry.content))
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
        const target = resolveImportToFile(entry.rel, spec, allPaths);
        if (target?.startsWith("views/")) {
          offenders.push(`${entry.rel} -> ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("prevents src/api/ from importing src/studio/", () => {
    const offenders: string[] = [];
    for (const entry of prodEntries) {
      if (!entry.rel.startsWith("api/")) {
        continue;
      }
      for (const spec of extractImports(entry.content)) {
        const target = resolveImportToFile(entry.rel, spec, allPaths);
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
        .map((spec) => resolveImportToFile(entry.rel, spec, allPaths))
        .filter((t): t is string => t !== null && !isTestFile(t));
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

  it("keeps App.tsx Studio & Hub workspace wrappers as flex-column min-h-0 containers so Hub pages scroll", () => {
    const appSource = entries.find((e) => e.rel === "App.tsx")?.content ?? "";
    const wrapperMatches = appSource.match(/flex flex-1 flex-col min-h-0 overflow-hidden/g) ?? [];
    expect(wrapperMatches.length).toBeGreaterThanOrEqual(2);
  });

  it("gates StudioWorkspace & HubShell mount on backendReady latch in App.tsx", () => {
    const appSource = entries.find((e) => e.rel === "App.tsx")?.content ?? "";
    const readyGateIdx = appSource.indexOf("!backendReady ?");
    const studioIdx = appSource.indexOf("<StudioWorkspace");
    expect(readyGateIdx).toBeGreaterThan(-1);
    expect(studioIdx).toBeGreaterThan(readyGateIdx);
  });

  it("guards NativeModelLibrary explicitly behind subView === \"models\" in StudioWorkspace.tsx", () => {
    const wsSource = entries.find((e) => e.rel === "studio/components/StudioWorkspace.tsx")?.content ?? "";
    expect(wsSource).toMatch(/subView === "models" \?\s*\(\s*<NativeModelLibrary/);
  });
});
