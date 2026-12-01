import { describe, expect, test } from "vitest";

const sourceFiles = import.meta.glob<string>("./**/*.{ts,vue}", { query: "?raw", import: "default", eager: true });

interface NodeBuiltinFs {
  readFileSync(path: URL, encoding: "utf-8"): string;
}

interface GlobalWithProcess {
  process?: {
    getBuiltinModule?: (name: string) => unknown;
  };
}

function readAppModeCss(): string {
  const fsMod = (globalThis as GlobalWithProcess).process?.getBuiltinModule?.("node:fs") as NodeBuiltinFs | undefined;
  if (!fsMod) throw new Error("Expected Node process.getBuiltinModule('node:fs') inside Vitest runner");
  return fsMod.readFileSync(new URL("./comfy/appMode.css", import.meta.url), "utf-8");
}

const FORBIDDEN_TS_IGNORE = "@" + "ts-ignore";
const FORBIDDEN_TS_EXPECT_ERROR = "@" + "ts-expect-error";
const FORBIDDEN_AS_ANY = new RegExp("\\bas\\s+" + "any\\b");

function normalizeRel(fromDir: string, specifier: string): string {
  const parts = fromDir === "." ? [] : fromDir.split("/");
  for (const segment of specifier.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function dirnamePosix(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : ".";
}

function resolveImports(globKey: string, content: string): string[] {
  const relFile = globKey.replace(/^\.\//, "");
  const fromDir = dirnamePosix(relFile);
  const specifiers: string[] = [];
  const pattern = /(?:import|export)\s+(?:type\s+)?(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of content.matchAll(pattern)) {
    const raw = match[1] ?? match[2];
    if (!raw || !raw.startsWith(".")) continue;
    specifiers.push(normalizeRel(fromDir, raw));
  }
  return specifiers;
}

function findLayerViolations(layerDir: string, forbiddenPrefixes: readonly string[]): string[] {
  const violations: string[] = [];
  const prefix = `./${layerDir}/`;
  for (const [globKey, content] of Object.entries(sourceFiles).sort(([a], [b]) => a.localeCompare(b))) {
    if (!globKey.startsWith(prefix) || globKey.endsWith(".test.ts")) continue;
    const rel = globKey.replace(/^\.\//, "");
    for (const target of resolveImports(globKey, content)) {
      if (forbiddenPrefixes.some((entry) => target === entry.slice(0, -1) || target.startsWith(entry))) {
        violations.push(`${rel} -> ${target}`);
      }
    }
  }
  return violations;
}

describe("frontend architecture boundaries and UI invariants", () => {
  test("document/ stays isolated from higher-level layers", () => {
    expect(
      findLayerViolations("document", ["library/", "comfy/", "integrations/", "ax/", "editor/", "ui/"]),
    ).toEqual([]);
  });

  test("ui/ never imports application or integration modules", () => {
    expect(
      findLayerViolations("ui", ["document/", "editor/", "comfy/", "ax/", "integrations/"]),
    ).toEqual([]);
  });

  test("comfy/history.ts never imports integrations/", () => {
    const content = sourceFiles["./comfy/history.ts"];
    expect(content).toBeTruthy();
    const targets = resolveImports("./comfy/history.ts", content ?? "");
    expect(targets.filter((target) => target.startsWith("integrations/"))).toEqual([]);
  });

  test("ax/ never imports editor/, comfy/, or integrations/", () => {
    expect(
      findLayerViolations("ax", ["editor/", "comfy/", "integrations/"]),
    ).toEqual([]);
  });

  test("zero unsafe TypeScript suppressions or casts exist across frontend/src", () => {
    const offenders: string[] = [];
    for (const [globKey, content] of Object.entries(sourceFiles).sort(([a], [b]) => a.localeCompare(b))) {
      const rel = globKey.replace(/^\.\//, "");
      const lines = content.split(/\r?\n/);
      lines.forEach((line: string, index: number) => {
        if (
          line.includes(FORBIDDEN_TS_IGNORE)
          || line.includes(FORBIDDEN_TS_EXPECT_ERROR)
          || FORBIDDEN_AS_ANY.test(line)
        ) {
          offenders.push(`${rel}:${index + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  test("appMode.css preserves rounded bottom corners on .prompt-ide-app-slot", () => {
    const appModeCss = readAppModeCss();
    expect(appModeCss).toMatch(/\.prompt-ide-app-slot\s*\{[^}]*border-radius:\s*14px\s*;/s);
    expect(appModeCss).toMatch(/\.prompt-ide-app-slot\s*>\s*\.prompt-ide\s*\{[^}]*border-radius:\s*inherit\s*;/s);
  });
});
