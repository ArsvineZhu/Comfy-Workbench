import { useMemo, useState } from "react";
import type { ConfigDescriptor, ConfigEntryView, ModelEntry } from "@comfy-workbench/protocol";
import { CheckCircle2, RotateCcw, Settings2, Sparkles } from "lucide-react";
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

type SectionKey = "appearance" | "studio" | "vision" | "compute" | "lora" | "security" | "llm";
const SECTION_ORDER: readonly SectionKey[] = [
  "appearance",
  "studio",
  "vision",
  "compute",
  "lora",
  "security",
  "llm",
];

const SUBGROUP_ORDER: Record<Exclude<SectionKey, "llm">, readonly string[]> = {
  appearance: ["theme", "typography"],
  studio: ["generation", "gallery"],
  vision: ["safety", "tagging", "worker"],
  compute: ["routing", "staging", "local"],
  lora: ["audit", "train", "calibration", "cloud"],
  security: ["tokens"],
};

function classifyKeySection(key: string): SectionKey {
  const p = key.split(".")[0] ?? "";
  if (p === "appearance" || p === "vision" || p === "compute" || p === "lora") return p;
  if (p === "generation" || p === "studio" || p === "ui") return "studio";
  if (p === "auth") return "security";
  return "studio";
}

function classifySubGroup(section: Exclude<SectionKey, "llm">, key: string): string {
  if (section === "appearance") {
    return key.includes("Font") ||
      key === "appearance.monoFontSize" ||
      key === "appearance.tagFontSize"
      ? "typography"
      : "theme";
  }
  if (section === "studio") return key.startsWith("generation.") ? "generation" : "gallery";
  if (section === "vision") {
    if (key.startsWith("vision.nsfw.")) return "safety";
    if (key.startsWith("vision.worker.")) return "worker";
    return "tagging";
  }
  if (section === "compute") {
    if (key.startsWith("compute.stager.")) return "staging";
    if (key.startsWith("compute.local.")) return "local";
    return "routing";
  }
  if (section === "lora") {
    if (key.startsWith("lora.train.")) return "train";
    if (key.startsWith("lora.calibration.")) return "calibration";
    if (key.startsWith("lora.cloud.")) return "cloud";
    return "audit";
  }
  return "tokens";
}

function resolveSubGroupLabel(
  t: Translate,
  section: Exclude<SectionKey, "llm">,
  sub: string,
): string {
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

function isFontKey(key: string): boolean {
  return (
    key === "appearance.uiFontFamily" ||
    key === "appearance.monoFontFamily" ||
    key === "appearance.tagFontFamily"
  );
}

function ConfigFieldRow({
  descriptor,
  entry,
  allValues,
  fonts,
  models,
  modelsLoading,
  pendingRestartKeys,
  onSet,
  onReset,
  busy,
}: {
  descriptor: ConfigDescriptor;
  entry: ConfigEntryView | undefined;
  allValues: ReadonlyMap<string, unknown>;
  fonts: readonly string[];
  models: readonly ModelEntry[];
  modelsLoading: boolean;
  pendingRestartKeys: ReadonlySet<string>;
  onSet: (key: string, value: unknown) => void;
  onReset: (key: string) => void;
  busy: boolean;
}) {
  const { t } = useI18n();
  const value = entry ? entry.value : descriptor.default;
  const isDefault = entry ? entry.isDefault : true;
  const showPendingRestart =
    Boolean(entry?.pendingRestart) || pendingRestartKeys.has(descriptor.key);
  const unmetDep = (descriptor.dependsOn ?? []).some((depKey) => {
    const v = allValues.get(depKey);
    return v === false || v === "" || v === 0;
  });
  const disabled = busy || unmetDep;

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
        {isFontKey(descriptor.key) && descriptor.kind !== "enum" ? (
          <FontCombobox
            label={label}
            presets={fontPresets}
            preset={
              typeof value === "string" && value !== "" && value !== "system" ? "custom" : "system"
            }
            custom={typeof value === "string" ? value : ""}
            fonts={fonts}
            onPreset={(p) => onSet(descriptor.key, p === "system" ? "" : p)}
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
        ) : descriptor.key === "compute.defaultStageExtras" ? (
          <ModelExtrasPicker
            models={models}
            selected={Array.isArray(value) ? value.map(String) : []}
            loading={modelsLoading}
            disabled={disabled}
            onChange={(next) => onSet(descriptor.key, next)}
          />
        ) : descriptor.kind === "list" && descriptor.choices?.length ? (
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
            disabled={disabled}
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

interface LLMDraftOverrides {
  readonly enabled?: boolean;
  readonly endpoint?: string;
  readonly model?: string;
  readonly timeoutSeconds?: number;
  readonly temperature?: number;
}

function LLMSettingsPane() {
  const { t } = useI18n();
  const llmQuery = useOpQuery("llm.settings.get");
  const updateMut = useOpMutation("llm.settings.update", { invalidateDomains: ["config"] });
  const testMut = useOpMutation("llm.testConnection");
  const cur = llmQuery.data;

  const [overrides, setOverrides] = useState<LLMDraftOverrides>({});
  const [actionUi, setActionUi] = useState<{ apiKeyDraft: string; testResult: string | null }>({
    apiKeyDraft: "",
    testResult: null,
  });

  const enabled = overrides.enabled ?? cur?.enabled ?? false;
  const endpoint = overrides.endpoint ?? cur?.endpoint ?? "";
  const model = overrides.model ?? cur?.model ?? "";
  const timeoutSeconds = overrides.timeoutSeconds ?? cur?.timeoutSeconds ?? 30;
  const temperature = overrides.temperature ?? cur?.temperature ?? 0.3;

  const handleSave = () => {
    const trimmedKey = actionUi.apiKeyDraft.trim();
    setActionUi({ apiKeyDraft: "", testResult: null });
    updateMut.mutate(
      {
        enabled,
        endpoint,
        model,
        timeoutSeconds,
        temperature,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      },
      { onSuccess: () => setOverrides({}) },
    );
  };

  const handleTest = async () => {
    setActionUi((prev) => ({ ...prev, testResult: null }));
    try {
      const res = await testMut.mutateAsync({
        endpoint: endpoint || undefined,
        model: model || undefined,
        apiKey: actionUi.apiKeyDraft.trim() || undefined,
      });
      setActionUi((prev) => ({
        ...prev,
        testResult: res.ok ? t("llm.testOk", { model: res.model }) : t("llm.testFail"),
      }));
    } catch {
      setActionUi((prev) => ({ ...prev, testResult: t("llm.testFail") }));
    }
  };

  return (
    <div className="space-y-4">
      {llmQuery.error ? <ErrorCard error={llmQuery.error} /> : null}
      {updateMut.error ? <ErrorCard error={updateMut.error} /> : null}
      <div className="settings-row">
        <div className="settings-row__meta">
          <span className="text-xs font-medium">{t("llm.enabled")}</span>
        </div>
        <Switch
          aria-label={t("llm.enabled")}
          checked={enabled}
          onCheckedChange={(next) => setOverrides((prev) => ({ ...prev, enabled: next }))}
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.endpoint")}</span>
          <Input
            value={endpoint}
            onChange={(e) => setOverrides((prev) => ({ ...prev, endpoint: e.target.value }))}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.model")}</span>
          <Input
            value={model}
            onChange={(e) => setOverrides((prev) => ({ ...prev, model: e.target.value }))}
          />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.timeoutSeconds")}</span>
          <div className="settings-compound-control">
            <Input
              type="number"
              min={1}
              max={300}
              value={String(timeoutSeconds)}
              onChange={(e) =>
                setOverrides((prev) => ({ ...prev, timeoutSeconds: Number(e.target.value) || 30 }))
              }
            />
            <span className="settings-unit-tag">{t("cfg.unit.s")}</span>
          </div>
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-[var(--fg-secondary)]">{t("llm.temperature")}</span>
          <Input
            type="number"
            step="0.05"
            min={0}
            max={2}
            value={String(temperature)}
            onChange={(e) =>
              setOverrides((prev) => ({ ...prev, temperature: Number(e.target.value) || 0 }))
            }
          />
        </label>
      </div>
      <div className="space-y-1 text-xs">
        <div className="flex items-center justify-between">
          <span className="text-[var(--fg-secondary)]">{t("llm.apiKey")}</span>
          {cur?.hasApiKey ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={updateMut.isPending}
              onClick={() => updateMut.mutate({ clearApiKey: true })}
            >
              {t("llm.clearApiKey")}
            </Button>
          ) : null}
        </div>
        <Input
          type="password"
          value={actionUi.apiKeyDraft}
          onChange={(e) => setActionUi((prev) => ({ ...prev, apiKeyDraft: e.target.value }))}
          placeholder={
            cur?.hasApiKey ? t("llm.apiKeySavedPlaceholder") : t("llm.apiKeyEmptyPlaceholder")
          }
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={testMut.isPending}
            onClick={() => void handleTest()}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{t("llm.testConnection")}</span>
          </Button>
          {actionUi.testResult ? (
            <span className="inline-flex items-center gap-1 text-xs text-[var(--fg-secondary)]">
              <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
              <span>{actionUi.testResult}</span>
            </span>
          ) : null}
        </div>
        <Button size="sm" variant="primary" disabled={updateMut.isPending} onClick={handleSave}>
          {t("llm.save")}
        </Button>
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
  const [activeSection, setActiveSection] = useState<SectionKey>(
    (SECTION_ORDER.includes(initialSection as SectionKey)
      ? initialSection
      : "appearance") as SectionKey,
  );
  const [activeSubGroup, setActiveSubGroup] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [pendingRestartKeys, setPendingRestartKeys] = useState<Set<string>>(() => new Set());

  const schemaQuery = useOpQuery("config.schema", {}, { enabled: open });
  const listQuery = useOpQuery("config.list", {}, { enabled: open });
  const fontsQuery = useOpQuery("system.fonts", {}, { enabled: open });

  const syncRestartOutcome = (outcome: { key: string; pendingRestart: boolean }) => {
    setPendingRestartKeys((prev) => {
      const next = new Set(prev);
      if (outcome.pendingRestart) next.add(outcome.key);
      else next.delete(outcome.key);
      return next;
    });
  };

  const setMut = useOpMutation("config.set", {
    invalidateDomains: ["config"],
    onSuccess: syncRestartOutcome,
  });
  const resetMut = useOpMutation("config.reset", {
    invalidateDomains: ["config"],
    onSuccess: syncRestartOutcome,
  });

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

  const visibleDescriptors = useMemo(() => {
    const raw = schemaQuery.data?.length
      ? schemaQuery.data
      : (listQuery.data ?? []).map((e) => e.descriptor);
    return raw.filter((d) => d.audience !== "internal" && !d.key.startsWith("intelligence."));
  }, [listQuery.data, schemaQuery.data]);

  const grouped = useMemo(() => {
    const buckets = new Map<SectionKey, ConfigDescriptor[]>(SECTION_ORDER.map((sec) => [sec, []]));
    const q = search.trim().toLowerCase();
    for (const desc of visibleDescriptors) {
      const labelText = resolveSettingLabel(t, desc.key).toLowerCase();
      const descText = resolveSettingDescription(t, desc).toLowerCase();
      if (
        !q ||
        labelText.includes(q) ||
        descText.includes(q) ||
        desc.key.toLowerCase().includes(q)
      ) {
        buckets.get(classifyKeySection(desc.key))?.push(desc);
      }
    }
    return buckets;
  }, [search, t, visibleDescriptors]);

  const availableSections = useMemo(
    () => SECTION_ORDER.filter((sec) => sec === "llm" || (grouped.get(sec)?.length ?? 0) > 0),
    [grouped],
  );
  const effectiveSection = availableSections.includes(activeSection)
    ? activeSection
    : (availableSections[0] ?? "appearance");
  const modelsQuery = useOpQuery(
    "models.list",
    {},
    { enabled: open && effectiveSection === "compute" },
  );
  const searchActive = search.trim().length > 0;
  const activeRows = searchActive
    ? SECTION_ORDER.flatMap((sec) => grouped.get(sec) ?? [])
    : (grouped.get(effectiveSection) ?? []);

  const sectionSubGroups = useMemo(() => {
    if (searchActive || effectiveSection === "llm") return [];
    const items = grouped.get(effectiveSection) ?? [];
    const bySub = new Map<string, ConfigDescriptor[]>();
    for (const d of items) {
      const sub = classifySubGroup(effectiveSection, d.key);
      const list = bySub.get(sub) ?? [];
      list.push(d);
      bySub.set(sub, list);
    }
    return SUBGROUP_ORDER[effectiveSection]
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

  const renderRow = (desc: ConfigDescriptor) => (
    <ConfigFieldRow
      key={desc.key}
      descriptor={desc}
      entry={entriesByKey.get(desc.key)}
      allValues={allValues}
      fonts={fontsQuery.data?.fonts ?? []}
      models={modelsQuery.data?.items ?? []}
      modelsLoading={modelsQuery.isPending}
      pendingRestartKeys={pendingRestartKeys}
      busy={setMut.isPending || resetMut.isPending}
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
            ) : activeRows.length === 0 ? (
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
                            effectiveSection as Exclude<SectionKey, "llm">,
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
                      {resolveSubGroupLabel(
                        t,
                        effectiveSection as Exclude<SectionKey, "llm">,
                        sg.id,
                      )}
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
