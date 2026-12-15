import { createContext, useContext, useEffect } from "react";
import type { ConfigEntryView } from "@comfy-workbench/protocol";
import type { Locale } from "./i18n";

export type ThemeMode = "dark" | "light" | "system";
export type PaletteName = "graphite" | "slate" | "zinc" | "obsidian" | "sand";
export type AccentName =
  "blue" | "indigo" | "cyan" | "teal" | "emerald" | "amber" | "rose" | "violet";
export type FontScaleName = "compact" | "normal" | "comfortable" | "large";

export interface AppearanceSnapshot {
  readonly locale: Locale;
  readonly theme: ThemeMode;
  readonly palette: PaletteName;
  readonly accent: AccentName;
  readonly uiFontFamily: string;
  readonly uiFontScale: FontScaleName;
  readonly monoFontFamily: string;
  readonly monoFontSize: number;
  readonly tagFontFamily: string;
  readonly tagFontSize: number;
  readonly showTagTranslations: boolean;
}

export const DEFAULT_APPEARANCE: AppearanceSnapshot = {
  locale: "zh-CN",
  theme: "dark",
  palette: "graphite",
  accent: "blue",
  uiFontFamily: "system",
  uiFontScale: "normal",
  monoFontFamily: "system",
  monoFontSize: 12,
  tagFontFamily: "ui",
  tagFontSize: 11,
  showTagTranslations: true,
};

const AppearanceContext = createContext<AppearanceSnapshot>(DEFAULT_APPEARANCE);
export const AppearanceProvider = AppearanceContext.Provider;

export function useAppearance(): AppearanceSnapshot {
  return useContext(AppearanceContext);
}

const FONT_SCALE_PX: Readonly<Record<FontScaleName, string>> = {
  compact: "14px",
  normal: "16px",
  comfortable: "17px",
  large: "18px",
};
const DEFAULT_UI_STACK =
  '"SF Pro Text", "SF Pro Display", -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
const DEFAULT_MONO_STACK =
  '"SF Mono", "Geist Mono", "JetBrains Mono", "Cascadia Code", "Consolas", "PingFang SC", "Microsoft YaHei UI", ui-monospace, monospace';

export const UI_FONT_PRESETS = [
  { value: "system", label: "System Sans" },
  { value: "Inter", label: "Inter" },
  { value: "Noto Sans SC", label: "Noto Sans SC" },
] as const;

export const MONO_FONT_PRESETS = [
  { value: "system", label: "System Mono" },
  { value: "JetBrains Mono", label: "JetBrains Mono" },
  { value: "Cascadia Code", label: "Cascadia Code" },
] as const;

const PALETTES = new Set<PaletteName>(["graphite", "slate", "zinc", "obsidian", "sand"]);
const ACCENTS = new Set<AccentName>([
  "blue",
  "indigo",
  "cyan",
  "teal",
  "emerald",
  "amber",
  "rose",
  "violet",
]);
const SCALES = new Set<FontScaleName>(["compact", "normal", "comfortable", "large"]);

export function resolveLocale(raw: unknown): Locale {
  return raw === "en-US" ? "en-US" : "zh-CN";
}

export function extractAppearance(
  entries: readonly ConfigEntryView[] | undefined,
): AppearanceSnapshot {
  if (!entries?.length) return DEFAULT_APPEARANCE;
  const byKey = new Map<string, unknown>();
  for (const e of entries) if (e.descriptor?.key) byKey.set(e.descriptor.key, e.value);
  const str = (k: string, d: string) =>
    typeof byKey.get(k) === "string" ? (byKey.get(k) as string) : d;
  const num = (k: string, d: number) =>
    typeof byKey.get(k) === "number" && Number.isFinite(byKey.get(k))
      ? (byKey.get(k) as number)
      : d;
  const themeRaw = str("appearance.theme", "dark");
  const paletteRaw = str("appearance.palette", "graphite") as PaletteName;
  const accentRaw = str("appearance.accent", "blue") as AccentName;
  const scaleRaw = str("appearance.uiFontScale", "normal") as FontScaleName;

  return {
    locale: resolveLocale(byKey.get("appearance.locale")),
    theme: themeRaw === "light" || themeRaw === "system" ? themeRaw : "dark",
    palette: PALETTES.has(paletteRaw) ? paletteRaw : "graphite",
    accent: ACCENTS.has(accentRaw) ? accentRaw : "blue",
    uiFontFamily: str("appearance.uiFontFamily", "system"),
    uiFontScale: SCALES.has(scaleRaw) ? scaleRaw : "normal",
    monoFontFamily: str("appearance.monoFontFamily", "system"),
    monoFontSize: Math.min(32, Math.max(8, num("appearance.monoFontSize", 12))),
    tagFontFamily: str("appearance.tagFontFamily", "ui"),
    tagFontSize: Math.min(28, Math.max(8, num("appearance.tagFontSize", 11))),
    showTagTranslations:
      typeof byKey.get("appearance.showTagTranslations") === "boolean"
        ? (byKey.get("appearance.showTagTranslations") as boolean)
        : true,
  };
}

export function applyAppearanceToDocument(snapshot: AppearanceSnapshot): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const prefersDark =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : true;
  root.lang = snapshot.locale;
  root.classList.toggle(
    "dark",
    snapshot.theme === "dark" || (snapshot.theme === "system" && prefersDark),
  );
  root.dataset.palette = snapshot.palette;
  root.dataset.accent = snapshot.accent;
  root.style.setProperty("--root-font-size", FONT_SCALE_PX[snapshot.uiFontScale]);

  const uiFamily = snapshot.uiFontFamily.trim();
  root.style.setProperty(
    "--font-ui",
    uiFamily && uiFamily !== "system"
      ? `${JSON.stringify(uiFamily)}, ${DEFAULT_UI_STACK}`
      : DEFAULT_UI_STACK,
  );
  const monoFamily = snapshot.monoFontFamily.trim();
  root.style.setProperty(
    "--font-mono",
    monoFamily && monoFamily !== "system"
      ? `${JSON.stringify(monoFamily)}, ${DEFAULT_MONO_STACK}`
      : DEFAULT_MONO_STACK,
  );
  root.style.setProperty("--font-mono-size", `${snapshot.monoFontSize}px`);

  const tagSpec = snapshot.tagFontFamily.trim();
  const tagStack =
    tagSpec === "mono"
      ? "var(--font-mono)"
      : tagSpec === "ui" || tagSpec === "system" || !tagSpec
        ? "var(--font-ui)"
        : `${JSON.stringify(tagSpec)}, var(--font-ui)`;
  root.style.setProperty("--font-tag", tagStack);
  root.style.setProperty("--font-tag-size", `${snapshot.tagFontSize}px`);
}

export function useAppearanceDocumentSync(snapshot: AppearanceSnapshot): void {
  useEffect(() => {
    applyAppearanceToDocument(snapshot);
    if (
      snapshot.theme !== "system" ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyAppearanceToDocument(snapshot);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [snapshot]);
}
