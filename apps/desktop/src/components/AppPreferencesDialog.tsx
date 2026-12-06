import { useEffect, useState } from "react";
import { Globe, Monitor, Moon, Palette, Sun, Type } from "lucide-react";
import {
  type AccentPreset,
  type AppearanceMode,
  type Locale,
  type MonoFontPreset,
  type MonoFontSize,
  type TagFontPreset,
  type TagFontSize,
  type UiFontPreset,
  type UiFontSize,
  systemApi,
} from "@/api/system";
import { FontCombobox } from "@/components/FontCombobox";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import type { MessageKey } from "@/i18n";
import { ACCENT_SWATCHES, PALETTE_SWATCHES } from "@/lib/appearance";
import type { AppearanceSettings } from "@/lib/settings";
import { cn } from "@/lib/utils";

interface AppPreferencesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prefs: AppearanceSettings;
  onChangePrefs: (patch: Partial<AppearanceSettings>) => void;
}

const UI_FONT_OPTIONS: Array<{ value: UiFontPreset; labelKey: MessageKey }> = [
  { value: "system", labelKey: "prefs.uiFont.preset.system" },
  { value: "inter", labelKey: "prefs.uiFont.preset.inter" },
  { value: "noto", labelKey: "prefs.uiFont.preset.noto" },
  { value: "serif", labelKey: "prefs.uiFont.preset.serif" },
  { value: "custom", labelKey: "prefs.uiFont.preset.custom" },
];

const MONO_FONT_OPTIONS: Array<{ value: MonoFontPreset; labelKey: MessageKey }> = [
  { value: "system", labelKey: "prefs.monoFont.preset.system" },
  { value: "jetbrains", labelKey: "prefs.monoFont.preset.jetbrains" },
  { value: "cascadia", labelKey: "prefs.monoFont.preset.cascadia" },
  { value: "fira", labelKey: "prefs.monoFont.preset.fira" },
  { value: "sarasa", labelKey: "prefs.monoFont.preset.sarasa" },
  { value: "custom", labelKey: "prefs.monoFont.preset.custom" },
];

const TAG_FONT_OPTIONS: Array<{ value: TagFontPreset; labelKey: MessageKey }> = [
  { value: "ui", labelKey: "prefs.tagFont.preset.ui" },
  { value: "mono", labelKey: "prefs.tagFont.preset.mono" },
  { value: "inter", labelKey: "prefs.tagFont.preset.inter" },
  { value: "jetbrains", labelKey: "prefs.tagFont.preset.jetbrains" },
  { value: "cascadia", labelKey: "prefs.tagFont.preset.cascadia" },
  { value: "fira", labelKey: "prefs.tagFont.preset.fira" },
  { value: "sarasa", labelKey: "prefs.tagFont.preset.sarasa" },
  { value: "custom", labelKey: "prefs.tagFont.preset.custom" },
];

let cachedSystemFonts: string[] | null = null;

export function AppPreferencesDialog({
  open,
  onOpenChange,
  prefs,
  onChangePrefs,
}: AppPreferencesDialogProps) {
  const { t } = useI18n();
  const [systemFonts, setSystemFonts] = useState<string[]>(() => cachedSystemFonts ?? []);

  useEffect(() => {
    if (!open || cachedSystemFonts !== null) {
      return;
    }
    let cancelled = false;
    systemApi
      .listSystemFonts()
      .then((res) => {
        cachedSystemFonts = res.fonts;
        if (!cancelled) {
          setSystemFonts(res.fonts);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open]);

  const previewTagSamples = t("prefs.preview.tagSamples")
    .split(",")
    .map((entry) => {
      const [en = "", zh = ""] = entry.split("|");
      return { en, zh };
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[88vh] overflow-y-auto space-y-4">
        <DialogTitle>{t("prefs.title")}</DialogTitle>

        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--fg-secondary)]">
            <Globe className="h-3.5 w-3.5" />
            <span>{t("prefs.section.language")}</span>
          </div>
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.language.label")}</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5">
                {(
                  [
                    ["zh-CN", "prefs.language.zh"],
                    ["en-US", "prefs.language.en"],
                  ] as Array<[Locale, MessageKey]>
                ).map(([code, labelKey]) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => onChangePrefs({ locale: code })}
                    className={cn(
                      "rounded px-3 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                      prefs.locale === code
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="inline-flex items-center gap-1.5 text-xs text-[var(--fg-primary)]">
                <span>{t("prefs.tagTranslations.label")}</span>
                <InfoTip text={t("prefs.tagTranslations.tip")} />
              </span>
              <Switch
                checked={prefs.showTagTranslations !== "off"}
                onCheckedChange={(checked) => onChangePrefs({ showTagTranslations: checked ? "on" : "off" })}
                aria-label={t("prefs.tagTranslations.label")}
              />
            </div>
          </div>
        </section>

        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--fg-secondary)]">
            <Palette className="h-3.5 w-3.5" />
            <span>{t("prefs.section.appearance")}</span>
          </div>
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
            <div className="flex items-center justify-between gap-4 px-3 py-2.5">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.appearance.mode")}</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5">
                {(
                  [
                    ["dark", "prefs.appearance.dark", Moon],
                    ["light", "prefs.appearance.light", Sun],
                    ["system", "prefs.appearance.system", Monitor],
                  ] as Array<[AppearanceMode, MessageKey, typeof Moon]>
                ).map(([mode, labelKey, Icon]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onChangePrefs({ appearance: mode })}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                      prefs.appearance === mode
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    <Icon className="h-3 w-3" />
                    <span>{t(labelKey)}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2 px-3 py-2.5">
              <span className="block text-xs text-[var(--fg-primary)]">{t("prefs.palette.label")}</span>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {PALETTE_SWATCHES.map((swatch) => {
                  const active = prefs.palette === swatch.id;
                  const labelKey = `prefs.palette.${swatch.id}` as MessageKey;
                  return (
                    <button
                      key={swatch.id}
                      type="button"
                      onClick={() => onChangePrefs({ palette: swatch.id })}
                      className={cn(
                        "flex items-center gap-2 rounded-md border px-2.5 py-2 text-left text-[11px] font-medium transition-colors cursor-pointer",
                        active
                          ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--fg-primary)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)]",
                      )}
                    >
                      <span className="flex h-4 w-5 shrink-0 overflow-hidden rounded border border-white/15">
                        <span className="w-2.5 h-full" style={{ backgroundColor: swatch.sidebar }} />
                        <span className="w-2.5 h-full" style={{ backgroundColor: swatch.app }} />
                      </span>
                      <span className="truncate">{t(labelKey)}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-3 py-2.5">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.accent.label")}</span>
              <div className="flex items-center gap-2">
                {ACCENT_SWATCHES.map((item) => {
                  const active = prefs.accent === item.id;
                  const labelKey = `prefs.accent.${item.id}` as MessageKey;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      title={t(labelKey)}
                      aria-label={t(labelKey)}
                      onClick={() => onChangePrefs({ accent: item.id as AccentPreset })}
                      className={cn(
                        "h-6 w-6 rounded-full border transition-transform cursor-pointer",
                        active
                          ? "scale-110 border-[var(--fg-primary)] ring-2 ring-[var(--geist-blue)]/50"
                          : "border-white/20 hover:scale-105",
                      )}
                      style={{ backgroundColor: item.hex }}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--fg-secondary)]">
            <Type className="h-3.5 w-3.5" />
            <span>{t("prefs.section.typography")}</span>
          </div>
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]">
            <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.uiFont.label")}</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-44">
                  <Select value={prefs.uiFont} onValueChange={(v) => onChangePrefs({ uiFont: v as UiFontPreset })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {UI_FONT_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {t(opt.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {prefs.uiFont === "custom" ? (
                  <FontCombobox
                    value={prefs.uiFontCustom}
                    fonts={systemFonts}
                    placeholder={t("prefs.uiFont.customPlaceholder")}
                    onCommit={(nextValue) => onChangePrefs({ uiFontCustom: nextValue })}
                    className="w-52"
                  />
                ) : null}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.uiFont.sizeLabel")}</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5">
                {(
                  [
                    ["compact", "prefs.uiFont.compact"],
                    ["normal", "prefs.uiFont.normal"],
                    ["comfortable", "prefs.uiFont.comfortable"],
                  ] as Array<[UiFontSize, MessageKey]>
                ).map(([size, labelKey]) => (
                  <button
                    key={size}
                    type="button"
                    onClick={() => onChangePrefs({ uiFontSize: size })}
                    className={cn(
                      "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                      prefs.uiFontSize === size
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.monoFont.label")}</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-44">
                  <Select value={prefs.monoFont} onValueChange={(v) => onChangePrefs({ monoFont: v as MonoFontPreset })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MONO_FONT_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {t(opt.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {prefs.monoFont === "custom" ? (
                  <FontCombobox
                    value={prefs.monoFontCustom}
                    fonts={systemFonts}
                    placeholder={t("prefs.monoFont.customPlaceholder")}
                    onCommit={(nextValue) => onChangePrefs({ monoFontCustom: nextValue })}
                    className="w-52"
                    inputClassName="tabular-mono"
                  />
                ) : null}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.monoFont.sizeLabel")}</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5 tabular-mono">
                {(["11", "12", "13", "14"] as MonoFontSize[]).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => onChangePrefs({ monoFontSize: sz })}
                    className={cn(
                      "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                      prefs.monoFontSize === sz
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {sz}px
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.tagFont.label")}</span>
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-44">
                  <Select value={prefs.tagFont} onValueChange={(v) => onChangePrefs({ tagFont: v as TagFontPreset })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {TAG_FONT_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {t(opt.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {prefs.tagFont === "custom" ? (
                  <FontCombobox
                    value={prefs.tagFontCustom}
                    fonts={systemFonts}
                    placeholder={t("prefs.tagFont.customPlaceholder")}
                    onCommit={(nextValue) => onChangePrefs({ tagFontCustom: nextValue })}
                    className="w-52"
                  />
                ) : null}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-3 py-2">
              <span className="text-xs text-[var(--fg-primary)]">{t("prefs.tagFont.sizeLabel")}</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-0.5 tabular-mono">
                {(["10", "11", "12", "13", "14"] as TagFontSize[]).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => onChangePrefs({ tagFontSize: sz })}
                    className={cn(
                      "rounded px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                      prefs.tagFontSize === sz
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                        : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    {sz}px
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2 bg-[var(--bg-surface)] px-3 py-2.5">
              <div className="text-xs text-[var(--fg-primary)]">{t("prefs.preview.uiSample")}</div>
              <div className="terminal-output text-[var(--fg-secondary)]">{t("prefs.preview.monoSample")}</div>
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {previewTagSamples.map((sample) => (
                  <span
                    key={sample.en}
                    className="font-tag inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5"
                  >
                    <span className="font-medium text-[var(--fg-primary)]">{sample.en}</span>
                    {prefs.showTagTranslations !== "off" && sample.zh && sample.zh !== sample.en ? (
                      <span className="text-[var(--fg-secondary)]">{sample.zh}</span>
                    ) : null}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        <div className="flex justify-end pt-1">
          <Button size="sm" variant="primary" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
