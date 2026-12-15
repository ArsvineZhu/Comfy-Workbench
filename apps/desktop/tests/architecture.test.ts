import registryTomlRaw from "../../../config/registry.toml?raw";
import { describe, expect, it } from "vitest";
import { commonMessages } from "../src/infra/i18n/messages/common";
import { agentMessages } from "../src/infra/i18n/messages/agent";
import { studioMessages } from "../src/infra/i18n/messages/studio";
import { settingsMessages } from "../src/infra/i18n/messages/settings";
import { domainMessages } from "../src/infra/i18n/messages/domains";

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
const CSS_FILES = import.meta.glob("../src/**/*.css");
const SRC_TEST_FILES = import.meta.glob("../src/**/*.{test,spec}.{ts,tsx}");

const ALLOWED_TOP_LEVEL = new Set([
  "main.tsx",
  "vite-env.d.ts",
  "infra",
  "ui",
  "styles",
  "domains",
  "app",
]);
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
  for (const seg of relativeSpec.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") stack.pop();
    else stack.push(seg);
  }
  return stack.join("/");
}

function resolveImportToFile(
  fromRel: string,
  spec: string,
  allPaths: ReadonlySet<string>,
): string | null {
  const base = spec.startsWith("@/")
    ? spec.slice(2)
    : spec.startsWith(".")
      ? joinPosix(fromRel.includes("/") ? fromRel.slice(0, fromRel.lastIndexOf("/")) : "", spec)
      : null;
  if (!base) return null;
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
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

function isHardcodedMultiWordEnglishUiProse(rawValue: string): boolean {
  const value = rawValue.trim();
  if (!value || !/\s/.test(value)) {
    return false;
  }
  if (
    /^(?:e\.g\.\s*)?[\d.,\s/-]+$/i.test(value) ||
    /^--[a-z0-9-]+/i.test(value) ||
    /^[~^$/\\]/.test(value) ||
    /[\\/=]/.test(value) ||
    /^(?:[a-z0-9_]+,\s*)+[a-z0-9_]+$/i.test(value) ||
    /^NoobAI-XL\b/.test(value)
  ) {
    return false;
  }
  const stripped = value.replace(/\.[a-z0-9]{1,12}\b/gi, "");
  const englishWords = stripped.match(/\b[A-Za-z]{2,}\b/g) ?? [];
  return englishWords.length >= 2;
}

interface ParsedRegistrySetting {
  readonly key: string;
  readonly audience: string;
  readonly surface?: string;
  readonly unit?: string;
  readonly choices: readonly string[];
}

function parseRegistrySettingsToml(rawToml: string): ParsedRegistrySetting[] {
  const blocks = rawToml.split(/^\[\[setting\]\]\s*$/m).slice(1);
  return blocks.map((block) => {
    const readStr = (field: string): string | undefined => {
      const m = block.match(new RegExp(`^\\s*${field}\\s*=\\s*"([^"]*)"`, "m"));
      return m?.[1];
    };
    const choicesMatch = block.match(/^\s*choices\s*=\s*\[([^\]]*)\]/m);
    const choices = choicesMatch?.[1]
      ? Array.from(choicesMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1] ?? "").filter(Boolean)
      : [];
    return {
      key: readStr("key") ?? "",
      audience: readStr("audience") ?? "owner",
      surface: readStr("surface"),
      unit: readStr("unit"),
      choices,
    };
  });
}

describe("frontend single-topology architecture gates", () => {
  const prodEntries = Object.entries(SRC_MODULES).map(([key, content]) => ({
    rel: normalizeSrcPath(key),
    content,
  }));
  const testEntries = Object.entries(TEST_MODULES).map(([key, content]) => ({
    rel: key.replace(/^\.\//, "tests/"),
    content,
  }));
  const allSrcPaths = new Set(prodEntries.map((e) => e.rel));

  it("enforces clean top-level src layout and zero embedded test files", () => {
    expect(
      prodEntries
        .map((e) => e.rel.split("/")[0] ?? "")
        .filter((top) => !ALLOWED_TOP_LEVEL.has(top)),
    ).toEqual([]);
    expect(Object.keys(SRC_TEST_FILES)).toEqual([]);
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
        if (
          entry.rel.startsWith("infra/") &&
          (target.startsWith("ui/") || target.startsWith("domains/") || target.startsWith("app/"))
        ) {
          violations.push(`${entry.rel} -> ${target}`);
        }
        if (
          entry.rel.startsWith("ui/") &&
          (target.startsWith("domains/") || target.startsWith("app/"))
        ) {
          violations.push(`${entry.rel} -> ${target}`);
        }
        if (entry.rel.startsWith("domains/")) {
          const ownDomain = entry.rel.split("/")[1];
          if (
            target.startsWith("app/") ||
            (target.startsWith("domains/") && target.split("/")[1] !== ownDomain)
          ) {
            violations.push(`${entry.rel} -> ${target}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("enforces single-topology Wails v3 IPC with zero HTTP/SSE/WS/Tauri/polling (F-02, F-03)", () => {
    const banned = new RegExp(
      [
        "\\bfetch\\s*\\(",
        "\\bXMLHttpRequest\\b",
        "\\bEventSource\\b",
        "\\bnew\\s+WebSocket\\b",
        "@tauri-apps",
        "@comfy-workbench/client",
        "\\bsetInterval\\s*\\(",
      ].join("|"),
    );
    expect(prodEntries.filter((e) => banned.test(e.content)).map((e) => e.rel)).toEqual([]);
    expect(
      prodEntries
        .filter(
          (e) =>
            e.rel !== "infra/ipc.ts" &&
            extractImports(e.content).some((s) => s.startsWith("@wailsio/")),
        )
        .map((e) => e.rel),
    ).toEqual([]);
  });

  it("forbids ts-ignore, ts-expect-error, as-any, and circular imports (F-04, F-05)", () => {
    const bannedTs = new RegExp(["@ts-ignore", "@ts-expect-error", "\\bas\\s+any\\b"].join("|"));
    expect(
      [...prodEntries, ...testEntries]
        .filter((e) => e.rel !== "tests/architecture.test.ts" && bannedTs.test(e.content))
        .map((e) => e.rel),
    ).toEqual([]);
    const graph = new Map<string, string[]>(
      prodEntries.map((e) => [
        e.rel,
        extractImports(e.content)
          .map((s) => resolveImportToFile(e.rel, s, allSrcPaths))
          .filter((t): t is string => t !== null),
      ]),
    );
    const visited = new Set<string>();
    const active = new Set<string>();
    const cycles: string[] = [];
    const dfs = (node: string, trail: string[]) => {
      visited.add(node);
      active.add(node);
      for (const next of graph.get(node) ?? []) {
        if (active.has(next)) {
          cycles.push([...trail.slice(trail.indexOf(next)), next].join(" -> "));
        } else if (!visited.has(next)) {
          dfs(next, [...trail, next]);
        }
      }
      active.delete(node);
    };
    for (const node of graph.keys()) {
      if (!visited.has(node)) dfs(node, [node]);
    }
    expect(cycles).toEqual([]);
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
        violations.push(
          `${entry.rel}: useState=${useStateCount} exceeds ${MAX_USE_STATE_PER_FILE}`,
        );
      }
      if (useEffectCount > MAX_USE_EFFECT_PER_FILE) {
        violations.push(
          `${entry.rel}: useEffect=${useEffectCount} exceeds ${MAX_USE_EFFECT_PER_FILE}`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("enforces i18n bilingual catalog completeness and zero hardcoded multi-word English JSX attributes (F-07)", () => {
    const emptyCatalogKeys: string[] = [];
    for (const [groupName, table] of Object.entries({
      common: commonMessages,
      agent: agentMessages,
      studio: studioMessages,
      settings: settingsMessages,
      domains: domainMessages,
    })) {
      for (const [key, pair] of Object.entries(
        table as Record<string, readonly [string, string]>,
      )) {
        if (!pair[0]?.trim() || !pair[1]?.trim()) {
          emptyCatalogKeys.push(`${groupName}:${key}`);
        }
      }
    }
    expect(emptyCatalogKeys).toEqual([]);

    const attrPattern = /\b(aria-label|placeholder|title)\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')/g;
    const hardcodedAttributes: string[] = [];
    for (const entry of prodEntries) {
      if (!entry.rel.endsWith(".tsx")) continue;
      for (const match of entry.content.matchAll(attrPattern)) {
        const attrName = match[1] ?? "";
        const attrVal = match[2] ?? match[3] ?? "";
        if (isHardcodedMultiWordEnglishUiProse(attrVal)) {
          const line = entry.content.slice(0, match.index ?? 0).split("\n").length;
          hardcodedAttributes.push(`${entry.rel}:${line}: ${attrName}="${attrVal}"`);
        }
      }
    }
    expect(hardcodedAttributes).toEqual([]);

    const jsxTextPattern = /<[A-Za-z][^>]*>([^<>{}\n]+)<\//g;
    const hardcodedJsxText: string[] = [];
    for (const entry of prodEntries) {
      if (!entry.rel.endsWith(".tsx")) continue;
      for (const match of entry.content.matchAll(jsxTextPattern)) {
        const rawText = match[1] ?? "";
        if (isHardcodedMultiWordEnglishUiProse(rawText)) {
          const line = entry.content.slice(0, match.index ?? 0).split("\n").length;
          hardcodedJsxText.push(`${entry.rel}:${line}: >${rawText.trim()}<`);
        }
      }
    }
    expect(hardcodedJsxText).toEqual([]);
  });

  it("enforces i18n placeholder parity between locales and across all t() call sites", () => {
    const extractPlaceholders = (text: string): Set<string> => {
      const out = new Set<string>();
      for (const m of text.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
        if (m[1]) out.add(m[1]);
      }
      return out;
    };

    const localeMismatches: string[] = [];
    const expectedByKey = new Map<string, Set<string>>();
    for (const [groupName, table] of Object.entries({
      common: commonMessages,
      agent: agentMessages,
      studio: studioMessages,
      settings: settingsMessages,
      domains: domainMessages,
    })) {
      for (const [key, pair] of Object.entries(
        table as Record<string, readonly [string, string]>,
      )) {
        const zhParams = extractPlaceholders(pair[0]);
        const enParams = extractPlaceholders(pair[1]);
        const zhList = [...zhParams].sort();
        const enList = [...enParams].sort();
        if (zhList.join(",") !== enList.join(",")) {
          localeMismatches.push(
            `${groupName}:${key} zh=[${zhList.join(",")}] en=[${enList.join(",")}]`,
          );
        }
        if (zhParams.size > 0 || enParams.size > 0) {
          expectedByKey.set(key, new Set([...zhParams, ...enParams]));
        }
      }
    }
    expect(localeMismatches).toEqual([]);

    const callMismatches: string[] = [];
    const callPattern = /\bt\(\s*["']([^"']+)["']\s*(?:,\s*\{([\s\S]*?)\})?\s*\)/g;
    for (const entry of prodEntries) {
      if (entry.rel.startsWith("infra/i18n/")) continue;
      for (const m of entry.content.matchAll(callPattern)) {
        const key = m[1] ?? "";
        const expected = expectedByKey.get(key);
        if (!expected) continue;
        const argsRaw = m[2] ?? "";
        const passed = new Set<string>();
        for (const argMatch of argsRaw.matchAll(/(?:^|[,\s])([A-Za-z0-9_]+)\s*(?::|,|$)/gm)) {
          if (argMatch[1]) passed.add(argMatch[1]);
        }
        const missing = [...expected].filter((p) => !passed.has(p));
        if (missing.length > 0) {
          const line = entry.content.slice(0, m.index ?? 0).split("\n").length;
          callMismatches.push(`${entry.rel}:${line} t("${key}") missing=[${missing.join(",")}]`);
        }
      }
    }
    expect(callMismatches).toEqual([]);
  });

  it("enforces complete bilingual settingsMessages coverage for every non-internal config/registry.toml descriptor", () => {
    const settings = parseRegistrySettingsToml(registryTomlRaw);
    expect(settings.length).toBeGreaterThan(40);

    const catalog: Record<string, readonly [string, string]> = {
      ...commonMessages,
      ...settingsMessages,
    };
    const missing: string[] = [];

    for (const item of settings) {
      if (item.audience === "internal") continue;
      for (const k of [`cfg.label.${item.key}`, `cfg.desc.${item.key}`]) {
        if (!catalog[k]) missing.push(k);
      }
      if (item.unit && !catalog[`cfg.unit.${item.unit}`]) {
        missing.push(`cfg.unit.${item.unit}`);
      }
      for (const ch of item.choices) {
        const ck = `cfg.choice.${item.key}.${ch}`;
        if (!catalog[ck]) missing.push(ck);
      }
      if (item.surface && item.surface.includes(".") && !item.surface.startsWith("intelligence.")) {
        const [sec, sub] = item.surface.split(".");
        const sk = `settings.sub.${sec}.${sub}`;
        if (!catalog[sk]) missing.push(sk);
      }
    }
    expect(missing).toEqual([]);
  });
});
