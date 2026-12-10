import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Globe, Monitor, Moon, Palette, Search, ShieldCheck, Sun, Type } from "lucide-react";
import { workbenchApi } from "@/api/http";
import type { AppearanceMode, Locale, UiFontSize } from "@/api/system";
import { AgentPreferencesPane } from "@/components/AgentPreferencesPane";
import { FontCombobox } from "@/components/FontCombobox";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { SearchInput } from "@/components/ui/search-input";
import { SegmentedControl, type SegmentedOption } from "@/components/ui/segmented-control";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";
import { type MessageKey, useI18n } from "@/i18n";
import { PALETTE_SWATCHES } from "@/lib/appearance";
import { ACCENT_OPTIONS, FONT_OPTIONS, type AppearanceSettings } from "@/lib/settings";
import "./AppPreferencesDialog.css";

export type PreferencesPageId = "appearance" | "language" | "typography" | "agent";

interface AppPreferencesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prefs: AppearanceSettings;
  onChangePrefs: (patch: Partial<AppearanceSettings>) => void;
  initialPage?: PreferencesPageId;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

type PageId = PreferencesPageId;
type SettingItem = {
  id: string;
  label: string;
  details?: ReactNode;
  wide?: boolean;
  control: ReactNode;
};
type SettingsPage = {
  id: PageId;
  title: string;
  icon: ReactNode;
  groups: SettingItem[][];
  preview?: ReactNode;
  customContent?: ReactNode;
};

const NO_FONTS: string[] = [];

function FontSetting<T extends string>({ options, preset, custom, fonts, label, namespace, onPreset, onFont }: {
  options: readonly T[];
  preset: T;
  custom: string;
  fonts: string[];
  label: string;
  namespace: "uiFont" | "monoFont" | "tagFont";
  onPreset: (preset: T) => void;
  onFont: (font: string) => void;
}) {
  const { t } = useI18n();
  return (
    <FontCombobox label={label} preset={preset} custom={custom} fonts={fonts}
      presets={options.filter((option) => option !== "custom").map((value) => ({
        value, label: t(("prefs." + namespace + ".preset." + value) as MessageKey),
      }))}
      onPreset={onPreset} onFont={onFont} />
  );
}

function FontSizeSetting<T extends string>({ value, choices, label, onChange }: {
  value: T;
  choices: readonly T[];
  label: string;
  onChange: (value: T) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const size = draft ?? Number(value);
  return (
    <div className="app-preferences__font-size">
      <Slider value={size} min={Number(choices[0])} max={Number(choices.at(-1))} step={1}
        aria-label={label} aria-valuetext={size + " px"}
        onPointerCancel={() => setDraft(null)}
        onValueChange={setDraft}
        onValueCommit={(next) => {
          const choice = choices.find((item) => Number(item) === next);
          setDraft(null);
          if (choice !== undefined && choice !== value) onChange(choice);
        }} />
      <span className="app-preferences__font-size-value tabular-mono" aria-hidden="true">{size} px</span>
    </div>
  );
}

export function AppPreferencesDialog({
  open,
  onOpenChange,
  prefs,
  onChangePrefs,
  initialPage = "appearance",
  onNotify,
}: AppPreferencesDialogProps) {
  const { t } = useI18n();
  const [page, setPage] = useState<PageId>(initialPage);
  const [search, setSearch] = useState("");
  useEffect(() => {
    if (open) {
      setPage(initialPage);
    }
  }, [initialPage, open]);
  const { data } = useQuery({
    queryKey: ["runtime", "system-fonts"],
    queryFn: ({ signal }) => workbenchApi.system.listFonts(signal),
    enabled: open && (page === "typography" || search.trim() !== ""),
    staleTime: Infinity,
  });
  const fonts = data?.fonts ?? NO_FONTS;

  const modes: SegmentedOption<AppearanceMode>[] = [
    { value: "dark", label: t("prefs.appearance.dark"), icon: <Moon /> },
    { value: "light", label: t("prefs.appearance.light"), icon: <Sun /> },
    { value: "system", label: t("prefs.appearance.system"), icon: <Monitor /> },
  ];
  const locales: SegmentedOption<Locale>[] = [
    { value: "zh-CN", label: t("prefs.language.zh") },
    { value: "en-US", label: t("prefs.language.en") },
  ];
  const uiSizes: SegmentedOption<UiFontSize>[] = [
    { value: "compact", label: t("prefs.uiFont.compact") },
    { value: "normal", label: t("prefs.uiFont.normal") },
    { value: "comfortable", label: t("prefs.uiFont.comfortable") },
  ];
  const uiFontLabel = t("prefs.uiFont.label");
  const monoFontLabel = t("prefs.monoFont.label");
  const tagFontLabel = t("prefs.tagFont.label");
  const bodySizeLabel = t("prefs.uiFont.sizeLabel");
  const monoSizeLabel = t("prefs.monoFont.sizeLabel");
  const tagSizeLabel = t("prefs.tagFont.sizeLabel");
  const languageLabel = t("prefs.language.label");
  const translationsLabel = t("prefs.tagTranslations.label");
  const appearanceLabel = t("prefs.appearance.mode");

  const pages: SettingsPage[] = [
    {
      id: "appearance", title: t("prefs.section.appearance"), icon: <Palette />,
      groups: [[
        { id: "mode", label: appearanceLabel,
          control: <SegmentedControl kind="selection" size="sm" value={prefs.appearance}
            options={modes} aria-label={appearanceLabel} onValueChange={(appearance) => onChangePrefs({ appearance })} /> },
        { id: "palette", label: t("prefs.palette.label"), wide: true,
          control: <div className="app-preferences__palette">
            {PALETTE_SWATCHES.map((swatch) => (
              <button key={swatch.id} type="button" aria-pressed={prefs.palette === swatch.id}
                onClick={() => onChangePrefs({ palette: swatch.id })} className="app-preferences__palette-option">
                <span className="app-preferences__palette-sample" aria-hidden="true"
                  style={{ background: "linear-gradient(90deg, " + swatch.sidebar + " 50%, " + swatch.app + " 50%)" }} />
                {t(("prefs.palette." + swatch.id) as MessageKey)}
              </button>
            ))}
          </div> },
        { id: "accent", label: t("prefs.accent.label"),
          control: <div className="app-preferences__accent">
            {ACCENT_OPTIONS.map((accent) => {
              const label = t(("prefs.accent." + accent) as MessageKey);
              return <button key={accent} type="button" title={label} aria-label={label}
                aria-pressed={prefs.accent === accent} onClick={() => onChangePrefs({ accent })}
                className="appearance-accent-swatch" data-accent-swatch={accent} />;
            })}
          </div> },
      ]],
    },
    {
      id: "language", title: t("prefs.section.language"), icon: <Globe />,
      groups: [[
        { id: "locale", label: languageLabel,
          control: <SegmentedControl kind="selection" size="sm" value={prefs.locale}
            options={locales} aria-label={languageLabel} onValueChange={(locale) => onChangePrefs({ locale })} /> },
        { id: "translations", label: translationsLabel, details: <InfoTip text={t("prefs.tagTranslations.tip")} />,
          control: <Switch checked={prefs.showTagTranslations !== "off"}
            onCheckedChange={(checked) => onChangePrefs({ showTagTranslations: checked ? "on" : "off" })}
            aria-label={translationsLabel} /> },
      ]],
    },
    {
      id: "typography", title: t("prefs.section.typography"), icon: <Type />,
      groups: [
        [
          { id: "ui-font", label: uiFontLabel,
            control: <FontSetting namespace="uiFont" label={uiFontLabel} options={FONT_OPTIONS.ui} fonts={fonts}
              preset={prefs.uiFont} custom={prefs.uiFontCustom}
              onPreset={(uiFont) => onChangePrefs({ uiFont })} onFont={(uiFontCustom) => onChangePrefs({ uiFont: "custom", uiFontCustom })} /> },
          { id: "ui-size", label: bodySizeLabel,
            control: <SegmentedControl kind="selection" size="sm" value={prefs.uiFontSize}
              options={uiSizes} aria-label={bodySizeLabel} onValueChange={(uiFontSize) => onChangePrefs({ uiFontSize })} /> },
        ],
        [
          { id: "mono-font", label: monoFontLabel,
            control: <FontSetting namespace="monoFont" label={monoFontLabel} options={FONT_OPTIONS.mono} fonts={fonts}
              preset={prefs.monoFont} custom={prefs.monoFontCustom}
              onPreset={(monoFont) => onChangePrefs({ monoFont })} onFont={(monoFontCustom) => onChangePrefs({ monoFont: "custom", monoFontCustom })} /> },
          { id: "mono-size", label: monoSizeLabel,
            control: <FontSizeSetting label={monoSizeLabel} choices={FONT_OPTIONS.monoSize} value={prefs.monoFontSize}
              onChange={(monoFontSize) => onChangePrefs({ monoFontSize })} /> },
        ],
        [
          { id: "tag-font", label: tagFontLabel,
            control: <FontSetting namespace="tagFont" label={tagFontLabel} options={FONT_OPTIONS.tag} fonts={fonts}
              preset={prefs.tagFont} custom={prefs.tagFontCustom}
              onPreset={(tagFont) => onChangePrefs({ tagFont })} onFont={(tagFontCustom) => onChangePrefs({ tagFont: "custom", tagFontCustom })} /> },
          { id: "tag-size", label: tagSizeLabel,
            control: <FontSizeSetting label={tagSizeLabel} choices={FONT_OPTIONS.tagSize} value={prefs.tagFontSize}
              onChange={(tagFontSize) => onChangePrefs({ tagFontSize })} /> },
        ],
      ],
      preview: (
        <div className="app-preferences__preview">
          <p>{t("prefs.preview.uiSample")}</p>
          <p className="terminal-output">{t("prefs.preview.monoSample")}</p>
          <div className="app-preferences__sample-tags">
            {t("prefs.preview.tagSamples").split(",").map((entry) => {
              const [en = "", zh = ""] = entry.split("|");
              return <span key={en} className="font-tag">{en}
                {prefs.showTagTranslations !== "off" && zh && zh !== en ? <span>{zh}</span> : null}
              </span>;
            })}
          </div>
        </div>
      ),
    },
    {
      id: "agent",
      title: t("prefs.section.agent"),
      icon: <ShieldCheck />,
      groups: [],
      customContent: <AgentPreferencesPane onNotify={onNotify} />,
    },
  ];

  const needle = search.trim().toLocaleLowerCase(prefs.locale);
  const visiblePages = needle ? pages.flatMap((item) => {
    if (item.title.toLocaleLowerCase(prefs.locale).includes(needle)) return [item];
    const groups = item.groups
      .map((group) => group.filter((row) => row.label.toLocaleLowerCase(prefs.locale).includes(needle)))
      .filter((group) => group.length);
    return groups.length ? [{ ...item, groups }] : [];
  }) : pages;
  const active = visiblePages.find((item) => item.id === page) ?? visiblePages[0];

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) setSearch("");
      onOpenChange(next);
    }}>
      <DialogContent className="app-preferences" aria-describedby={undefined}>
        <aside className="app-preferences__sidebar">
          <DialogTitle className="app-preferences__title">{t("prefs.title")}</DialogTitle>
          <SearchInput aria-label={t("prefs.search")} placeholder={t("prefs.search")} value={search} onValueChange={setSearch} />
          <nav className="app-preferences__navigation" aria-label={t("prefs.title")}>
            {visiblePages.map((item) => (
              <button key={item.id} type="button" aria-current={active?.id === item.id ? "page" : undefined}
                onClick={() => setPage(item.id)}>
                {item.icon}<span>{item.title}</span>
              </button>
            ))}
          </nav>
        </aside>
        <section className="app-preferences__main">
          <header className="app-preferences__header">
            <h2>{active?.title ?? t("prefs.search")}</h2>
          </header>
          <div className="app-preferences__content" key={active?.id}>
            {active ? (
              active.customContent ?? (
                <>
                  {active.groups.map((group) => (
                    <div key={group[0]?.id} className="app-preferences__group">
                      {group.map((item) => (
                        <div key={item.id} className="app-preferences__row" data-wide={item.wide || undefined}>
                          <div className="app-preferences__label">{item.label}{item.details}</div>
                          {item.control}
                        </div>
                      ))}
                    </div>
                  ))}
                  {needle ? null : active.preview}
                </>
              )
            ) : <p className="app-preferences__empty"><Search aria-hidden="true" />{t("prefs.searchEmpty")}</p>}
          </div>
        </section>
      </DialogContent>
    </Dialog>
  );
}
