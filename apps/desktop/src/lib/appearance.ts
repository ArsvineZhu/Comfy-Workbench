import type {
  AccentPreset,
  AppearanceMode,
  Locale,
  MonoFontPreset,
  PalettePreset,
  StudioSettings,
  TagFontPreset,
  UiFontPreset,
  UiFontSize,
} from "@/api/system";
import { readStorageJson, writeStorageJson } from "@/lib/storage";

export type AppearanceSettings = Pick<
  StudioSettings,
  | "locale"
  | "appearance"
  | "palette"
  | "accent"
  | "uiFont"
  | "uiFontCustom"
  | "monoFont"
  | "monoFontCustom"
  | "uiFontSize"
  | "monoFontSize"
  | "tagFont"
  | "tagFontCustom"
  | "tagFontSize"
> & {
  showTagTranslations: "on" | "off";
};

const DEFAULT_APPEARANCE: AppearanceSettings = {
  locale: "zh-CN",
  appearance: "dark",
  palette: "graphite",
  accent: "blue",
  uiFont: "system",
  uiFontCustom: "",
  monoFont: "system",
  monoFontCustom: "",
  uiFontSize: "normal",
  monoFontSize: "12",
  tagFont: "ui",
  tagFontCustom: "",
  tagFontSize: "11",
  showTagTranslations: "on",
};

const STORAGE_KEY = "comfystudio.appearance.v1";

const UI_FONT_STACKS: Record<Exclude<UiFontPreset, "custom">, string> = {
  system: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  inter: '"Inter", "Geist", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  noto: '"Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei UI", sans-serif',
  serif: '"Noto Serif SC", "Source Han Serif SC", Georgia, "Times New Roman", serif',
};

const MONO_FONT_STACKS: Record<Exclude<MonoFontPreset, "custom">, string> = {
  system: '"SF Mono", "Geist Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace',
  jetbrains: '"JetBrains Mono", "Cascadia Mono", ui-monospace, monospace',
  cascadia: '"Cascadia Code", "Cascadia Mono", ui-monospace, monospace',
  fira: '"Fira Code", "JetBrains Mono", ui-monospace, monospace',
  sarasa: '"Sarasa Mono SC", "Sarasa Term SC", "Cascadia Mono", ui-monospace, monospace',
};

const UI_ROOT_SIZES: Record<UiFontSize, string> = {
  compact: "15px",
  normal: "16px",
  comfortable: "17px",
};

export const PALETTE_SWATCHES: Array<{ id: PalettePreset; app: string; sidebar: string; surface: string }> = [
  { id: "graphite", app: "#111113", sidebar: "#161618", surface: "#18181b" },
  { id: "slate", app: "#0f1219", sidebar: "#141822", surface: "#181d29" },
  { id: "warm", app: "#141311", sidebar: "#1a1816", surface: "#201d1a" },
  { id: "oled", app: "#080809", sidebar: "#0e0e10", surface: "#131316" },
];

export const ACCENT_SWATCHES: Array<{ id: AccentPreset; hex: string }> = [
  { id: "blue", hex: "#0a84ff" },
  { id: "indigo", hex: "#7d7aff" },
  { id: "emerald", hex: "#34d399" },
  { id: "amber", hex: "#fbbf24" },
  { id: "rose", hex: "#fb7185" },
];

function quoteCustomFont(raw: string): string {
  const cleaned = raw.trim().replaceAll('"', "");
  if (!cleaned) {
    return "";
  }
  return cleaned.includes(",") ? cleaned : `"${cleaned}"`;
}

function resolveEffectiveDark(mode: AppearanceMode): boolean {
  if (mode === "dark") {
    return true;
  }
  if (mode === "light") {
    return false;
  }
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function appearanceEquals(a: AppearanceSettings, b: AppearanceSettings): boolean {
  return (
    a.locale === b.locale &&
    a.appearance === b.appearance &&
    a.palette === b.palette &&
    a.accent === b.accent &&
    a.uiFont === b.uiFont &&
    a.uiFontCustom === b.uiFontCustom &&
    a.monoFont === b.monoFont &&
    a.monoFontCustom === b.monoFontCustom &&
    a.uiFontSize === b.uiFontSize &&
    a.monoFontSize === b.monoFontSize &&
    a.tagFont === b.tagFont &&
    a.tagFontCustom === b.tagFontCustom &&
    a.tagFontSize === b.tagFontSize &&
    a.showTagTranslations === b.showTagTranslations
  );
}

export function applyAppearance(prefs: AppearanceSettings): void {
  const root = document.documentElement;
  const isDark = resolveEffectiveDark(prefs.appearance);
  root.classList.toggle("dark", isDark);
  root.dataset.palette = prefs.palette;
  root.dataset.accent = prefs.accent;
  root.dataset.tagTranslations = prefs.showTagTranslations ?? "on";
  root.lang = prefs.locale;

  const uiStack =
    prefs.uiFont === "custom" && quoteCustomFont(prefs.uiFontCustom)
      ? `${quoteCustomFont(prefs.uiFontCustom)}, ${UI_FONT_STACKS.system}`
      : UI_FONT_STACKS[prefs.uiFont === "custom" ? "system" : prefs.uiFont];

  const monoStack =
    prefs.monoFont === "custom" && quoteCustomFont(prefs.monoFontCustom)
      ? `${quoteCustomFont(prefs.monoFontCustom)}, ${MONO_FONT_STACKS.system}`
      : MONO_FONT_STACKS[prefs.monoFont === "custom" ? "system" : prefs.monoFont];

  root.style.setProperty("--font-ui", uiStack);
  root.style.setProperty("--font-mono", monoStack);
  root.style.setProperty("--root-font-size", UI_ROOT_SIZES[prefs.uiFontSize]);
  root.style.setProperty("--font-mono-size", `${prefs.monoFontSize}px`);

  const tagFont: TagFontPreset = prefs.tagFont ?? "ui";
  let tagStack = uiStack;
  if (tagFont === "mono") {
    tagStack = monoStack;
  } else if (tagFont === "custom" && quoteCustomFont(prefs.tagFontCustom)) {
    tagStack = `${quoteCustomFont(prefs.tagFontCustom)}, ${uiStack}`;
  } else if (tagFont === "inter") {
    tagStack = UI_FONT_STACKS.inter;
  } else if (tagFont !== "ui" && tagFont !== "custom") {
    tagStack = `${MONO_FONT_STACKS[tagFont]}, ${uiStack}`;
  }
  root.style.setProperty("--font-tag", tagStack);
  root.style.setProperty("--font-tag-size", `${prefs.tagFontSize}px`);
}

export function extractAppearance(settings: StudioSettings): AppearanceSettings {
  return {
    locale: settings.locale,
    appearance: settings.appearance,
    palette: settings.palette,
    accent: settings.accent,
    uiFont: settings.uiFont,
    uiFontCustom: settings.uiFontCustom,
    monoFont: settings.monoFont,
    monoFontCustom: settings.monoFontCustom,
    uiFontSize: settings.uiFontSize,
    monoFontSize: settings.monoFontSize,
    tagFont: settings.tagFont,
    tagFontCustom: settings.tagFontCustom,
    tagFontSize: settings.tagFontSize,
    showTagTranslations: settings.showTagTranslations === "off" ? "off" : "on",
  };
}

export function loadCachedAppearance(): AppearanceSettings {
  const parsed = readStorageJson<Partial<AppearanceSettings>>(STORAGE_KEY, {});
  const locale: Locale = parsed.locale === "en-US" ? "en-US" : "zh-CN";
  return { ...DEFAULT_APPEARANCE, ...parsed, locale };
}

export function saveCachedAppearance(prefs: AppearanceSettings): void {
  writeStorageJson(STORAGE_KEY, prefs);
}
