import { useMemo, useState } from "react";
import type { ConfigDescriptor, ConfigEntryView, ModelEntry } from "@comfy-workbench/protocol";
import { RotateCcw, Settings2 } from "lucide-react";
import { MONO_FONT_PRESETS, UI_FONT_PRESETS } from "@/infra/appearance";
import { isMessageKey, useI18n, type Translate } from "@/infra/i18n";
import { useOpMutation, useOpQuery } from "@/infra/query";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  ErrorCard,
  FontCombobox,
  Input,
  SearchInput,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from "@/ui";
import { LLMSettingsPane } from "./LLMSettingsPane";
import {
  BytesControl,
  DurationControl,
  ModelExtrasPicker,
  MultiChoiceControl,
  NumericSettingControl,
} from "./SettingControls";
import "@/styles/domains/settings.css";

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialSection?: string;
}

type ConfigSectionKey = "appearance" | "studio" | "vision" | "compute" | "lora" | "security";
type SectionKey = ConfigSectionKey | "llm";

const SECTION_ORDER: readonly SectionKey[] = [
  "appearance",
  "studio",
  "vision",
  "compute",
  "lora",
  "security",
  "llm",
];

const CONFIG_SECTIONS = new Set<ConfigSectionKey>([
  "appearance",
  "studio",
  "vision",
  "compute",
  "lora",
  "security",
]);

const SUBGROUP_ORDER: Record<ConfigSectionKey, readonly string[]> = {
  appearance: ["theme", "typography"],
  studio: ["generation", "gallery"],
  vision: ["safety", "tagging", "worker"],
  compute: ["routing", "staging", "local"],
  lora: ["audit", "train", "calibration", "cloud"],
  security: ["tokens"],
};

function parseDescriptorSurface(descriptor: ConfigDescriptor): {
  readonly section: ConfigSectionKey;
  readonly subgroup: string;
} | null {
  const [rawSec = "", rawSub = ""] = (descriptor.surface ?? "").split(".");
  if (!CONFIG_SECTIONS.has(rawSec as ConfigSectionKey)) return null;
  const section = rawSec as ConfigSectionKey;
  const subgroup = rawSub || SUBGROUP_ORDER[section][0] || "general";
  return { section, subgroup };
}

function resolveSubGroupLabel(t: Translate, section: ConfigSectionKey, sub: string): string {
  const msgKey = `settings.sub.${section}.${sub}`;
  return isMessageKey(msgKey) ? t(msgKey) : sub;
}

function humanizeConfigKey(key: string): string {
  const leaf = key.split(".").slice(1).join(" · ") || key;
  return leaf.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

function resolveSettingLabel(t: Translate, key: string): string {
  const msgKey = `cfg.label.${key}`;
  return isMessageKey(msgKey) ? t(msgKey) : humanizeConfigKey(key);
}

function resolveSettingDescription(t: Translate, descriptor: ConfigDescriptor): string {
  const msgKey = `cfg.desc.${descriptor.key}`;
  return isMessageKey(msgKey) ? t(msgKey) : descriptor.impact;
}

function resolveSettingChoice(t: Translate, key: string, choice: string): string {
  const msgKey = `cfg.choice.${key}.${choice}`;
  return isMessageKey(msgKey) ? t(msgKey) : choice;
}

function normalizeSection(raw: string | undefined): SectionKey {
  return SECTION_ORDER.includes(raw as SectionKey) ? (raw as SectionKey) : "appearance";
}

function ConfigFieldRow({
  descriptor,
  entry,
  allValues,
  fonts,
  models,
  modelsLoading,
  onSet,
  onReset,
  savingThisKey,
  resettingThisKey,
}: {
  descriptor: ConfigDescriptor;
  entry: ConfigEntryView | undefined;
  allValues: ReadonlyMap<string, unknown>;
  fonts: readonly string[];
  models: readonly ModelEntry[];
  modelsLoading: boolean;
  onSet: (key: string, value: unknown) => void;
  onReset: (key: string) => void;
  savingThisKey: boolean;
  resettingThisKey: boolean;
}) {
  const { t } = useI18n();
  const value = entry ? entry.value : descriptor.default;
  const isDefault = entry ? entry.isDefault : true;
  const showPendingRestart = Boolean(entry?.pendingRestart);
  const unmetDep = (descriptor.dependsOn ?? []).some((depKey) => {
    const v = allValues.get(depKey);
    return v === false || v === "" || v === 0;
  });
  const busy = savingThisKey || resettingThisKey;
  const disabled = busy || unmetDep;
  const numericDisabled = descriptor.widget === "slider" ? resettingThisKey || unmetDep : disabled;

  const formattedValue = Array.isArray(value) ? value.join(", ") : String(value ?? "");
  const [editingText, setEditingText] = useState<string | null>(null);
  const draftText = editingText ?? formattedValue;

  const commitText = () => {
    if (editingText === null) return;
    setEditingText(null);
    if (descriptor.kind === "list") {
      onSet(
        descriptor.key,
        draftText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (descriptor.kind === "int" || descriptor.kind === "bytes") {
      const n = Number.parseInt(draftText, 10);
      if (Number.isFinite(n)) onSet(descriptor.key, n);
    } else if (descriptor.kind === "float") {
      const n = Number.parseFloat(draftText);
      if (Number.isFinite(n)) onSet(descriptor.key, n);
    } else if (formattedValue !== draftText) {
      onSet(descriptor.key, draftText);
    }
  };

  const label = resolveSettingLabel(t, descriptor.key);
  const description = resolveSettingDescription(t, descriptor);
  const fontPresets =
    descriptor.key === "appearance.monoFontFamily"
      ? [
          ...MONO_FONT_PRESETS.map((p) =>
            p.value === "system" ? { value: p.value, label: t("cfg.font.systemMono") } : p,
          ),
          { value: "custom", label: t("cfg.font.custom") },
        ]
      : [
          ...UI_FONT_PRESETS.map((p) =>
            p.value === "system" ? { value: p.value, label: t("cfg.font.systemSans") } : p,
          ),
          { value: "custom", label: t("cfg.font.custom") },
        ];
  const rawFont = typeof value === "string" && value.trim() ? value.trim() : "system";
  const matchedFontPreset = fontPresets.find((p) => p.value !== "custom" && p.value === rawFont);

  return (
    <div className="settings-row" data-config-key={descriptor.key}>
      <div className="settings-row__meta">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-[var(--fg-primary)]">{label}</span>
          {descriptor.effect === "restart" && !showPendingRestart ? (
            <Badge variant="outline">{t("cfg.effect.restart")}</Badge>
          ) : null}
          {!isDefault ? <Badge variant="blue">{t("settings.modifiedBadge")}</Badge> : null}
          {showPendingRestart ? (
            <Badge variant="amber" data-testid={`pending-restart-${descriptor.key}`}>
              {t("settings.pendingRestart")}
            </Badge>
          ) : null}
        </div>
        {description ? (
          <p className="mt-0.5 text-[11px] text-[var(--fg-muted)]">{description}</p>
        ) : null}
      </div>

      <div className="settings-row__control">
        {descriptor.widget === "font" && descriptor.kind !== "enum" ? (
          <FontCombobox
            label={label}
            presets={fontPresets}
            preset={matchedFontPreset ? matchedFontPreset.value : "custom"}
            custom={matchedFontPreset ? "" : rawFont}
            fonts={fonts}
            onPreset={(p) => {
              if (p !== "custom") onSet(descriptor.key, p);
            }}
            onFont={(family) => onSet(descriptor.key, family)}
          />
        ) : descriptor.kind === "bool" ? (
          <Switch
            aria-label={label}
            checked={Boolean(value)}
            disabled={disabled}
            onCheckedChange={(checked) => onSet(descriptor.key, checked)}
          />
        ) : descriptor.kind === "enum" && descriptor.choices?.length ? (
          descriptor.choices.length <= 3 ? (
            <SegmentedControl
              size="sm"
              kind="selection"
              aria-label={label}
              value={String(value ?? descriptor.choices[0])}
              onValueChange={(next) => onSet(descriptor.key, next)}
              options={descriptor.choices.map((c) => ({
                value: c,
                label: resolveSettingChoice(t, descriptor.key, c),
                disabled,
              }))}
            />
          ) : (
            <div className="w-44">
              <Select
                value={String(value ?? descriptor.choices[0])}
                onValueChange={(next) => onSet(descriptor.key, next)}
                disabled={disabled}
              >
                <SelectTrigger aria-label={label}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {descriptor.choices.map((c) => (
                    <SelectItem key={c} value={c}>
                      {resolveSettingChoice(t, descriptor.key, c)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )
        ) : descriptor.kind === "duration" ? (
          <DurationControl
            descriptor={descriptor}
            value={value}
            label={label}
            disabled={disabled}
            onCommit={(next) => onSet(descriptor.key, next)}
          />
        ) : descriptor.kind === "bytes" ? (
          <BytesControl
            descriptor={descriptor}
            value={value}
            label={label}
            disabled={disabled}
            onCommit={(next) => onSet(descriptor.key, next)}
          />
        ) : descriptor.widget === "modelPicker" ? (
          <ModelExtrasPicker
            models={models}
            selected={Array.isArray(value) ? value.map(String) : []}
            loading={modelsLoading}
            disabled={disabled}
            onChange={(next) => onSet(descriptor.key, next)}
          />
        ) : (descriptor.widget === "multiChoice" || descriptor.kind === "list") &&
          descriptor.choices?.length ? (
          <MultiChoiceControl
            choices={descriptor.choices}
            selected={Array.isArray(value) ? value.map(String) : []}
            disabled={disabled}
            resolveChoice={(choice) => resolveSettingChoice(t, descriptor.key, choice)}
            onChange={(next) => onSet(descriptor.key, next)}
          />
        ) : descriptor.kind === "int" || descriptor.kind === "float" ? (
          <NumericSettingControl
            descriptor={descriptor}
            value={value}
            label={label}
            disabled={numericDisabled}
            onCommit={(next) => onSet(descriptor.key, next)}
          />
        ) : (
          <Input
            aria-label={label}
            value={draftText}
            disabled={disabled}
            onChange={(e) => setEditingText(e.target.value)}
            onBlur={commitText}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitText();
              }
            }}
            className="w-52"
          />
        )}
        {!isDefault ? (
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={busy}
            aria-label={`${t("common.reset")} ${label}`}
            title={t("common.reset")}
            onClick={() => {
              setEditingText(null);
              onReset(descriptor.key);
            }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function SettingsDialog({
  open,
  onOpenChange,
  initialSection = "appearance",
}: SettingsDialogProps) {
  const { t } = useI18n();
  const [prevDialogSession, setPrevDialogSession] = useState({ open, initialSection });
  const [activeSection, setActiveSection] = useState<SectionKey>(() =>
    normalizeSection(initialSection),
  );
  const [activeSubGroup, setActiveSubGroup] = useState<string>("all");
  const [search, setSearch] = useState("");

  if (prevDialogSession.open !== open || prevDialogSession.initialSection !== initialSection) {
    setPrevDialogSession({ open, initialSection });
    setSearch("");
    setActiveSubGroup("all");
    if (open) {
      setActiveSection(normalizeSection(initialSection));
    }
  }

  const schemaQuery = useOpQuery("config.schema", {}, { enabled: open });
  const listQuery = useOpQuery("config.list", {}, { enabled: open });
  const fontsQuery = useOpQuery("system.fonts", {}, { enabled: open });

  const setMut = useOpMutation("config.set", { invalidateDomains: ["config"] });
  const resetMut = useOpMutation("config.reset", { invalidateDomains: ["config"] });

  const entriesByKey = useMemo(
    () => new Map((listQuery.data ?? []).map((item) => [item.descriptor.key, item])),
    [listQuery.data],
  );
  const allValues = useMemo(() => {
    const map = new Map<string, unknown>();
    for (const d of schemaQuery.data ?? []) map.set(d.key, d.default);
    for (const item of listQuery.data ?? []) map.set(item.descriptor.key, item.value);
    return map;
  }, [listQuery.data, schemaQuery.data]);

  const rawDescriptors = useMemo(
    () =>
      schemaQuery.data?.length ? schemaQuery.data : (listQuery.data ?? []).map((e) => e.descriptor),
    [listQuery.data, schemaQuery.data],
  );

  const visibleDescriptors = useMemo(
    () =>
      rawDescriptors.filter(
        (d) =>
          d.audience !== "internal" &&
          !d.surface?.startsWith("intelligence.") &&
          parseDescriptorSurface(d) !== null,
      ),
    [rawDescriptors],
  );

  const grouped = useMemo(() => {
    const buckets = new Map<SectionKey, ConfigDescriptor[]>(SECTION_ORDER.map((sec) => [sec, []]));
    const q = search.trim().toLowerCase();
    for (const desc of visibleDescriptors) {
      const parsed = parseDescriptorSurface(desc);
      if (!parsed) continue;
      const labelText = resolveSettingLabel(t, desc.key).toLowerCase();
      const descText = resolveSettingDescription(t, desc).toLowerCase();
      if (
        !q ||
        labelText.includes(q) ||
        descText.includes(q) ||
        desc.key.toLowerCase().includes(q)
      ) {
        buckets.get(parsed.section)?.push(desc);
      }
    }
    return buckets;
  }, [search, t, visibleDescriptors]);

  const llmMatchesSearch = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return false;
    const terms = [
      "llm",
      "openai",
      "gpt",
      "api key",
      "intelligence",
      t("settings.group.llm"),
      t("llm.enabled"),
      t("llm.endpoint"),
      t("llm.model"),
      t("llm.timeoutSeconds"),
      t("llm.temperature"),
      t("llm.apiKey"),
      t("llm.testConnection"),
    ];
    for (const d of rawDescriptors) {
      if (d.surface?.startsWith("intelligence.") || d.key.startsWith("intelligence.")) {
        terms.push(d.key, resolveSettingLabel(t, d.key), resolveSettingDescription(t, d));
      }
    }
    return terms.some((term) => term.toLowerCase().includes(q));
  }, [rawDescriptors, search, t]);

  const availableSections = useMemo(
    () => SECTION_ORDER.filter((sec) => sec === "llm" || (grouped.get(sec)?.length ?? 0) > 0),
    [grouped],
  );
  const effectiveSection = availableSections.includes(activeSection)
    ? activeSection
    : (availableSections[0] ?? "appearance");
  const searchActive = search.trim().length > 0;
  const modelsQuery = useOpQuery(
    "models.list",
    {},
    { enabled: open && (effectiveSection === "compute" || searchActive) },
  );
  const activeRows = searchActive
    ? SECTION_ORDER.flatMap((sec) => grouped.get(sec) ?? [])
    : (grouped.get(effectiveSection) ?? []);

  const sectionSubGroups = useMemo(() => {
    if (searchActive || effectiveSection === "llm") return [];
    const items = grouped.get(effectiveSection) ?? [];
    const bySub = new Map<string, ConfigDescriptor[]>();
    for (const d of items) {
      const sub = parseDescriptorSurface(d)?.subgroup ?? "general";
      const list = bySub.get(sub) ?? [];
      list.push(d);
      bySub.set(sub, list);
    }
    const orderedIds = [
      ...SUBGROUP_ORDER[effectiveSection],
      ...[...bySub.keys()].filter((id) => !SUBGROUP_ORDER[effectiveSection].includes(id)),
    ];
    return orderedIds
      .filter((id) => (bySub.get(id)?.length ?? 0) > 0)
      .map((id) => ({ id, items: bySub.get(id) ?? [] }));
  }, [effectiveSection, grouped, searchActive]);

  const effectiveSubGroup =
    activeSubGroup === "all" || sectionSubGroups.some((sg) => sg.id === activeSubGroup)
      ? activeSubGroup
      : "all";
  const visibleSubGroups =
    effectiveSubGroup === "all"
      ? sectionSubGroups
      : sectionSubGroups.filter((sg) => sg.id === effectiveSubGroup);

  const activeSetKey = setMut.isPending ? setMut.variables?.key : undefined;
  const activeResetKey = resetMut.isPending ? resetMut.variables?.key : undefined;

  const renderRow = (desc: ConfigDescriptor) => (
    <ConfigFieldRow
      key={desc.key}
      descriptor={desc}
      entry={entriesByKey.get(desc.key)}
      allValues={allValues}
      fonts={fontsQuery.data?.fonts ?? []}
      models={modelsQuery.data?.items ?? []}
      modelsLoading={modelsQuery.isPending}
      savingThisKey={activeSetKey === desc.key}
      resettingThisKey={activeResetKey === desc.key}
      onSet={(key, value) => setMut.mutate({ key, value })}
      onReset={(key) => resetMut.mutate({ key })}
    />
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="settings-dialog">
        <div className="settings-dialog__header">
          <div className="flex items-center gap-2">
            <Settings2 className="h-4 w-4 text-[var(--fg-secondary)]" />
            <DialogTitle>{t("settings.title")}</DialogTitle>
          </div>
          <div className="w-60">
            <SearchInput
              value={search}
              onValueChange={(next) => {
                setSearch(next);
                setActiveSubGroup("all");
              }}
              placeholder={t("prefs.search")}
              aria-label={t("prefs.search")}
            />
          </div>
        </div>
        <div className="settings-dialog__body">
          <nav className="settings-dialog__nav" aria-label={t("settings.title")}>
            {availableSections.map((sec) => (
              <button
                key={sec}
                type="button"
                data-active={!searchActive && effectiveSection === sec ? "true" : "false"}
                className="settings-dialog__nav-btn"
                onClick={() => {
                  setSearch("");
                  setActiveSection(sec);
                  setActiveSubGroup("all");
                }}
              >
                <span>{t(`settings.group.${sec}`)}</span>
                {sec !== "llm" ? (
                  <span className="tabular-mono text-[11px] text-[var(--fg-muted)]">
                    {grouped.get(sec)?.length ?? 0}
                  </span>
                ) : null}
              </button>
            ))}
          </nav>
          <div className="settings-dialog__content">
            {schemaQuery.error ? <ErrorCard error={schemaQuery.error} className="mb-3" /> : null}
            {setMut.error ? <ErrorCard error={setMut.error} className="mb-3" /> : null}
            {!searchActive && effectiveSection === "llm" ? (
              <LLMSettingsPane />
            ) : activeRows.length === 0 && (!searchActive || !llmMatchesSearch) ? (
              <p className="py-8 text-center text-xs text-[var(--fg-muted)]">
                {t("prefs.searchEmpty")}
              </p>
            ) : searchActive ? (
              <div className="settings-groups-stack">
                {SECTION_ORDER.filter(
                  (sec) => sec !== "llm" && (grouped.get(sec)?.length ?? 0) > 0,
                ).map((sec) => (
                  <section key={sec} className="settings-group">
                    <h3 className="settings-group__title">{t(`settings.group.${sec}`)}</h3>
                    <div className="settings-group__card">
                      {(grouped.get(sec) ?? []).map(renderRow)}
                    </div>
                  </section>
                ))}
                {llmMatchesSearch ? (
                  <section key="llm" className="settings-group">
                    <h3 className="settings-group__title">{t("settings.group.llm")}</h3>
                    <div className="settings-group__card p-4">
                      <LLMSettingsPane />
                    </div>
                  </section>
                ) : null}
              </div>
            ) : (
              <div className="settings-groups-stack">
                {sectionSubGroups.length >= 2 ? (
                  <div className="settings-subtabs">
                    <SegmentedControl
                      size="sm"
                      kind="selection"
                      aria-label={t(`settings.group.${effectiveSection}`)}
                      value={effectiveSubGroup}
                      onValueChange={setActiveSubGroup}
                      options={[
                        { value: "all", label: t("settings.sub.all") },
                        ...sectionSubGroups.map((sg) => ({
                          value: sg.id,
                          label: resolveSubGroupLabel(
                            t,
                            effectiveSection as ConfigSectionKey,
                            sg.id,
                          ),
                        })),
                      ]}
                    />
                  </div>
                ) : null}
                {visibleSubGroups.map((sg) => (
                  <section key={sg.id} className="settings-group">
                    <h3 className="settings-group__title">
                      {resolveSubGroupLabel(t, effectiveSection as ConfigSectionKey, sg.id)}
                    </h3>
                    <div className="settings-group__card">{sg.items.map(renderRow)}</div>
                  </section>
                ))}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
