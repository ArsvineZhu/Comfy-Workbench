import type { ConfigDescriptor, SettingsSchema } from "@comfy-workbench/protocol";
import type { Locale } from "@/i18n";
import { readStorageJson, writeStorageJson } from "@/lib/storage";

export const FALLBACK_ACCENT_OPTIONS = ["blue", "indigo", "emerald", "amber", "rose"] as const;
export const FALLBACK_GPU_OPTIONS = ["L4", "A100", "T4"] as const;
export const FALLBACK_FONT_OPTIONS = {
  ui: ["system", "inter", "noto", "serif", "custom"] as const,
  mono: ["system", "jetbrains", "cascadia", "fira", "sarasa", "custom"] as const,
  tag: ["ui", "mono", "inter", "jetbrains", "cascadia", "fira", "sarasa", "custom"] as const,
  monoSize: ["11", "12", "13", "14"] as const,
  tagSize: ["10", "11", "12", "13", "14", "15"] as const,
};

export type ComputeTarget = "cloud" | "local";
export type VisionComputeMode = "auto" | "cloud" | "local";
export type GpuPreset = (typeof FALLBACK_GPU_OPTIONS)[number];
export type AppearanceMode = "dark" | "light" | "system";
export type PalettePreset = "graphite" | "slate" | "warm" | "oled";
type UiFontPreset = (typeof FALLBACK_FONT_OPTIONS.ui)[number];
type MonoFontPreset = (typeof FALLBACK_FONT_OPTIONS.mono)[number];
type TagFontPreset = (typeof FALLBACK_FONT_OPTIONS.tag)[number];
export type UiFontSize = "compact" | "normal" | "comfortable";
type MonoFontSize = (typeof FALLBACK_FONT_OPTIONS.monoSize)[number];
type TagFontSize = (typeof FALLBACK_FONT_OPTIONS.tagSize)[number];
type ToggleSetting = "on" | "off";

export interface ComputeSettings {
  computeTarget: ComputeTarget;
  visionCompute: VisionComputeMode;
  defaultGpu: GpuPreset;
  defaultStageProfile: string;
  defaultStageInclude: string;
  defaultStageDriveLoras: ToggleSetting;
}

export interface AppearanceSettings {
  locale: Locale;
  appearance: AppearanceMode;
  palette: PalettePreset;
  accent: (typeof FALLBACK_ACCENT_OPTIONS)[number];
  uiFont: UiFontPreset;
  uiFontCustom: string;
  monoFont: MonoFontPreset;
  monoFontCustom: string;
  uiFontSize: UiFontSize;
  monoFontSize: MonoFontSize;
  tagFont: TagFontPreset;
  tagFontCustom: string;
  tagFontSize: TagFontSize;
  showTagTranslations: ToggleSetting;
}

export type StudioSettings = ComputeSettings & AppearanceSettings;

export const DEFAULT_COMPUTE: ComputeSettings = {
  computeTarget: "cloud", visionCompute: "auto", defaultGpu: "L4",
  defaultStageProfile: "wai", defaultStageInclude: "", defaultStageDriveLoras: "on",
};

const DEFAULT_APPEARANCE: AppearanceSettings = {
  locale: "zh-CN", appearance: "dark", palette: "graphite", accent: "blue",
  uiFont: "system", uiFontCustom: "", monoFont: "system", monoFontCustom: "",
  uiFontSize: "normal", monoFontSize: "12", tagFont: "ui", tagFontCustom: "",
  tagFontSize: "11", showTagTranslations: "on",
};

const APPEARANCE_CHOICES: { [K in keyof AppearanceSettings]?: readonly string[] } = {
  locale: ["zh-CN", "en-US"], appearance: ["dark", "light", "system"],
  palette: ["graphite", "slate", "warm", "oled"], accent: FALLBACK_ACCENT_OPTIONS,
  uiFont: FALLBACK_FONT_OPTIONS.ui, monoFont: FALLBACK_FONT_OPTIONS.mono,
  uiFontSize: ["compact", "normal", "comfortable"], monoFontSize: FALLBACK_FONT_OPTIONS.monoSize,
  tagFont: FALLBACK_FONT_OPTIONS.tag, tagFontSize: FALLBACK_FONT_OPTIONS.tagSize,
  showTagTranslations: ["on", "off"],
};

const COMPUTE_CHOICES: { [K in keyof ComputeSettings]?: readonly string[] } = {
  computeTarget: ["cloud", "local"], visionCompute: ["auto", "cloud", "local"],
  defaultGpu: FALLBACK_GPU_OPTIONS, defaultStageDriveLoras: ["on", "off"],
};

const STORAGE_KEY = "workbench.appearance.v1";

export function getSettingDescriptor(schema: SettingsSchema | null | undefined, category: string, key: string): ConfigDescriptor | undefined {
  return schema?.categories[category]?.[key];
}

export function getSettingChoices<T extends string>(
  schema: SettingsSchema | null | undefined,
  category: string,
  key: string,
  fallback: readonly T[],
): readonly T[] {
  const choices = getSettingDescriptor(schema, category, key)?.choices;
  if (!choices?.length) return fallback;
  const allowed = new Set<string>(fallback);
  const filtered = choices.filter((c): c is T => allowed.has(c));
  return filtered.length > 0 ? filtered : fallback;
}

function resolveCategorySettings<T extends { [K in keyof T]: string }>(
  defaults: T,
  fallbackChoices: { [K in keyof T]?: readonly string[] },
  categorySchema: Record<string, ConfigDescriptor> | undefined,
  input: unknown,
): T {
  const values = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const result = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof T & string)[]) {
    const desc = categorySchema?.[key];
    const raw = values[key];
    const candidate = typeof raw === "string" ? raw.trim() : undefined;
    const allowed = desc?.choices?.length ? desc.choices : fallbackChoices[key];
    const fallbackDefault = desc?.default ?? defaults[key];
    const valid = candidate !== undefined && (allowed ? allowed.includes(candidate) : candidate !== "" || fallbackDefault === "");
    result[key] = (valid ? candidate : fallbackDefault) as T[typeof key];
  }
  return result;
}

export function selectAppearance(input: unknown, schema?: SettingsSchema | null): AppearanceSettings {
  return resolveCategorySettings(DEFAULT_APPEARANCE, APPEARANCE_CHOICES, schema?.categories.appearance, input);
}

export function selectCompute(input: unknown, schema?: SettingsSchema | null): ComputeSettings {
  return resolveCategorySettings(DEFAULT_COMPUTE, COMPUTE_CHOICES, schema?.categories.compute, input);
}

const UI_FONT_STACKS: Record<Exclude<UiFontPreset, "custom">, string> = {
  system: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  inter: '"Inter", "Geist", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  noto: '"Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei UI", sans-serif',
  serif: '"Noto Serif SC", "Source Han Serif SC", "Source Han Serif CN", "Songti SC", Georgia, "Times New Roman", "Microsoft YaHei UI", serif',
};

const MONO_FONT_BASE: Record<Exclude<MonoFontPreset, "custom">, string> = {
  system: '"SF Mono", "Geist Mono", "Cascadia Mono", "Consolas"',
  jetbrains: '"JetBrains Mono", "Cascadia Mono"',
  cascadia: '"Cascadia Code", "Cascadia Mono"',
  fira: '"Fira Code", "JetBrains Mono"',
  sarasa: '"Sarasa Mono SC", "Sarasa Term SC", "Cascadia Mono"',
};

const MONO_CJK_SANS = '"PingFang SC", "Noto Sans SC", "Microsoft YaHei UI"';
const MONO_CJK_SERIF = `"Noto Serif SC", "Source Han Serif SC", ${MONO_CJK_SANS}`;
const UI_ROOT_SIZES: Record<UiFontSize, string> = { compact: "15px", normal: "16px", comfortable: "17px" };

export const PALETTE_SWATCHES: Array<{ id: PalettePreset; app: string; sidebar: string; surface: string }> = [
  { id: "graphite", app: "#111113", sidebar: "#161618", surface: "#18181b" },
  { id: "slate", app: "#0f1219", sidebar: "#141822", surface: "#181d29" },
  { id: "warm", app: "#141311", sidebar: "#1a1816", surface: "#201d1a" },
  { id: "oled", app: "#080809", sidebar: "#0e0e10", surface: "#131316" },
];

function quoteCustomFont(raw: string): string {
  const cleaned = raw.trim().replaceAll('"', "");
  return !cleaned ? "" : cleaned.includes(",") ? cleaned : `"${cleaned}"`;
}

export function appearanceEquals(a: AppearanceSettings, b: AppearanceSettings): boolean {
  return (Object.keys(a) as (keyof AppearanceSettings)[]).every((key) => a[key] === b[key]);
}

export function applyAppearance(prefs: AppearanceSettings): void {
  const root = document.documentElement;
  const isDark =
    prefs.appearance === "dark" ||
    (prefs.appearance === "system" &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.classList.toggle("dark", isDark);
  root.dataset.palette = prefs.palette;
  root.dataset.accent = prefs.accent;
  root.dataset.tagTranslations = prefs.showTagTranslations;
  root.lang = prefs.locale;

  const customUi = prefs.uiFont === "custom" ? quoteCustomFont(prefs.uiFontCustom) : "";
  const customMono = prefs.monoFont === "custom" ? quoteCustomFont(prefs.monoFontCustom) : "";
  const customTag = prefs.tagFont === "custom" ? quoteCustomFont(prefs.tagFontCustom) : "";

  const uiStack = customUi ? `${customUi}, ${UI_FONT_STACKS.system}` : UI_FONT_STACKS[prefs.uiFont === "custom" ? "system" : prefs.uiFont];
  const monoCjk = prefs.uiFont === "serif" ? MONO_CJK_SERIF : customUi ? `${customUi}, ${MONO_CJK_SANS}` : MONO_CJK_SANS;
  const monoBase = customMono ? `${customMono}, ${MONO_FONT_BASE.system}` : MONO_FONT_BASE[prefs.monoFont === "custom" ? "system" : prefs.monoFont];
  const monoStack = `${monoBase}, ${monoCjk}, ui-monospace, monospace`;
  const tagStack =
    prefs.tagFont === "mono" ? monoStack
    : prefs.tagFont === "inter" ? UI_FONT_STACKS.inter
    : customTag ? `${customTag}, ${uiStack}`
    : prefs.tagFont !== "ui" && prefs.tagFont !== "custom" ? `${MONO_FONT_BASE[prefs.tagFont]}, ${uiStack}`
    : uiStack;

  root.style.setProperty("--font-ui", uiStack);
  root.style.setProperty("--font-display", uiStack);
  root.style.setProperty("--font-mono", monoStack);
  root.style.setProperty("--font-tag", tagStack);
  root.style.setProperty("--root-font-size", UI_ROOT_SIZES[prefs.uiFontSize]);
  root.style.setProperty("--font-mono-size", `${prefs.monoFontSize}px`);
  root.style.setProperty("--font-tag-size", `${prefs.tagFontSize}px`);
}

export function loadCachedAppearance(): AppearanceSettings {
  return selectAppearance(readStorageJson<unknown>(STORAGE_KEY, {}));
}

export function saveCachedAppearance(prefs: AppearanceSettings): void {
  writeStorageJson(STORAGE_KEY, prefs);
}
