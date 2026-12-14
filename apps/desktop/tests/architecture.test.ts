import { describe, expect, it } from "vitest";
const SRC_MODULES = import.meta.glob("../src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const TEST_MODULES = import.meta.glob("./**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const CSS_FILES = import.meta.glob("../src/**/*.css");
const SRC_TEST_FILES = import.meta.glob("../src/**/*.{test,spec}.{ts,tsx}");
const ALLOWED_TOP_LEVEL = new Set(["main.tsx", "vite-env.d.ts", "infra", "ui", "styles", "domains", "app"]);
const MAX_USE_STATE_PER_FILE = 12;
const MAX_USE_EFFECT_PER_FILE = 5;
function normalizeSrcPath(rawKey: string): string {
  return rawKey.replace(/^\.\.\/src\//, "");
}
function extractImports(content: string): string[] {
  return Array.from(
    content.matchAll(/(?:from|import)\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g),
    (m) => m[1] ?? m[2] ?? "",
  ).filter(Boolean);
}
function joinPosix(baseDir: string, relativeSpec: string): string {
  const stack = baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const seg of relativeSpec.split("/")) { if (!seg || seg === ".") continue; if (seg === "..") stack.pop(); else stack.push(seg); }
  return stack.join("/");
}
function resolveImportToFile(fromRel: string, spec: string, allPaths: ReadonlySet<string>): string | null {
  const base = spec.startsWith("@/")
    ? spec.slice(2)
    : spec.startsWith(".")
      ? joinPosix(fromRel.includes("/") ? fromRel.slice(0, fromRel.lastIndexOf("/")) : "", spec)
      : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (allPaths.has(candidate)) return candidate;
  }
  return null;
}
function countHookCalls(content: string, hookName: "useState" | "useEffect"): number {
  const pattern = new RegExp(`\\b${hookName}\\s*(?:<|\\()`, "g");
  return Array.from(content.matchAll(pattern)).length;
}
function hasComplexityAllowComment(content: string): boolean {
  return /\/\/\s*(?:complexity-allow|state-budget-allow):\s*\S+/.test(content);
}
describe("frontend single-topology architecture gates", () => {
  const prodEntries = Object.entries(SRC_MODULES).map(([key, content]) => ({ rel: normalizeSrcPath(key), content }));
  const testEntries = Object.entries(TEST_MODULES).map(([key, content]) => ({ rel: key.replace(/^\.\//, "tests/"), content }));
  const allSrcPaths = new Set(prodEntries.map((e) => e.rel));
  it("enforces clean top-level src layout and zero embedded test files", () => {
    expect(prodEntries.map((e) => e.rel.split("/")[0] ?? "").filter((top) => !ALLOWED_TOP_LEVEL.has(top))).toEqual([]); expect(Object.keys(SRC_TEST_FILES)).toEqual([]);
    const strayCss = Object.keys(CSS_FILES)
      .map(normalizeSrcPath)
      .filter((rel) => !rel.startsWith("styles/") && !/^domains\/[^/]+\/[^/]+\.css$/.test(rel));
    expect(strayCss).toEqual([]);
  });
  it("enforces unidirectional layer boundaries and zero sibling-domain imports (F-01)", () => {
    const violations: string[] = [];
    for (const entry of prodEntries) {
      for (const spec of extractImports(entry.content)) {
        const target = resolveImportToFile(entry.rel, spec, allSrcPaths);
        if (!target) continue;
        if (entry.rel.startsWith("infra/") && (target.startsWith("ui/") || target.startsWith("domains/") || target.startsWith("app/"))) {
          violations.push(`${entry.rel} -> ${target}`);
        }
        if (entry.rel.startsWith("ui/") && (target.startsWith("domains/") || target.startsWith("app/"))) {
          violations.push(`${entry.rel} -> ${target}`);
        }
        if (entry.rel.startsWith("domains/")) {
          const ownDomain = entry.rel.split("/")[1];
          if (target.startsWith("app/") || (target.startsWith("domains/") && target.split("/")[1] !== ownDomain)) {
            violations.push(`${entry.rel} -> ${target}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
  it("enforces single-topology Wails v3 IPC with zero HTTP/SSE/WS/Tauri/polling (F-02, F-03)", () => {
    const banned = new RegExp(["\\bfetch\\s*\\(", "\\bXMLHttpRequest\\b", "\\bEventSource\\b", "\\bnew\\s+WebSocket\\b", "@tauri-apps", "@comfy-workbench/client", "\\bsetInterval\\s*\\("].join("|")); expect(prodEntries.filter((e) => banned.test(e.content)).map((e) => e.rel)).toEqual([]);
    expect(prodEntries.filter((e) => e.rel !== "infra/ipc.ts" && extractImports(e.content).some((s) => s.startsWith("@wailsio/"))).map((e) => e.rel)).toEqual([]);
  });
  it("forbids ts-ignore, ts-expect-error, as-any, and circular imports (F-04, F-05)", () => {
    const bannedTs = new RegExp(["@ts-ignore", "@ts-expect-error", "\\bas\\s+any\\b"].join("|")); expect([...prodEntries, ...testEntries].filter((e) => e.rel !== "tests/architecture.test.ts" && bannedTs.test(e.content)).map((e) => e.rel)).toEqual([]);
    const graph = new Map<string, string[]>(prodEntries.map((e) => [e.rel, extractImports(e.content).map((s) => resolveImportToFile(e.rel, s, allSrcPaths)).filter((t): t is string => t !== null)])); const visited = new Set<string>(); const active = new Set<string>(); const cycles: string[] = [];
    const dfs = (node: string, trail: string[]) => {
      visited.add(node); active.add(node);
      for (const next of graph.get(node) ?? []) { if (active.has(next)) cycles.push([...trail.slice(trail.indexOf(next)), next].join(" -> ")); else if (!visited.has(next)) dfs(next, [...trail, next]); }
      active.delete(node);
    };
    for (const node of graph.keys()) if (!visited.has(node)) dfs(node, [node]); expect(cycles).toEqual([]);
  });
  it("imports global Tailwind stylesheet before application components in main.tsx", () => {
    const main = prodEntries.find((e) => e.rel === "main.tsx");
    expect(main).toBeDefined();
    const specs = extractImports(main!.content);
    const cssIdx = specs.indexOf("./styles/index.css");
    const appIdx = specs.indexOf("./app/App");
    expect(cssIdx).toBeGreaterThanOrEqual(0);
    expect(appIdx).toBeGreaterThan(cssIdx);
  });
  it("enforces pragmatic state fan-out and effect discipline across production files (F-06)", () => {
    const violations: string[] = [];
    for (const entry of prodEntries) {
      if (hasComplexityAllowComment(entry.content)) continue;
      const useStateCount = countHookCalls(entry.content, "useState");
      const useEffectCount = countHookCalls(entry.content, "useEffect");
      if (useStateCount > MAX_USE_STATE_PER_FILE) {
        violations.push(`${entry.rel}: useState=${useStateCount} exceeds ${MAX_USE_STATE_PER_FILE}`);
      }
      if (useEffectCount > MAX_USE_EFFECT_PER_FILE) {
        violations.push(`${entry.rel}: useEffect=${useEffectCount} exceeds ${MAX_USE_EFFECT_PER_FILE}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
