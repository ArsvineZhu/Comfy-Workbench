import { useEffect, useState } from "react";
import { BookMarked, Check, PlugZap, Plus, Save, Sparkles, Trash2 } from "lucide-react";
import type { CustomTagEntry, SceneTagGroups, TagEntry } from "@comfy-workbench/protocol";
import type { MessageKey } from "../../../infra/i18n";
import { callOp } from "../../../infra/ipc";
import {
  Button,
  Disclosure,
  Input,
  SearchInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  cn,
} from "../../../ui";
import {
  formatTagPostCount,
  formatWorkbenchErrorMessage,
  useStudioText,
} from "../model/studioText";

const DICT_CATEGORIES: ReadonlyArray<{
  readonly id: "all" | number;
  readonly key: MessageKey;
}> = [
  { id: "all", key: "studio.allTags" },
  { id: 0, key: "studio.generalTags" },
  { id: 4, key: "studio.characterTags" },
  { id: 3, key: "studio.copyrightTags" },
  { id: 1, key: "studio.artistTags" },
  { id: 5, key: "studio.metaTags" },
];

const SCENE_GROUP_SPECS: ReadonlyArray<{
  readonly key: keyof SceneTagGroups;
  readonly titleKey: MessageKey;
  readonly negative?: boolean;
}> = [
  { key: "triggers", titleKey: "studio.groupTriggers" },
  { key: "style", titleKey: "studio.groupStyle" },
  { key: "character", titleKey: "studio.groupCharacter" },
  { key: "wardrobe", titleKey: "studio.groupWardrobe" },
  { key: "pose", titleKey: "studio.groupPose" },
  { key: "environment", titleKey: "studio.groupEnvironment" },
  { key: "lighting", titleKey: "studio.groupLighting" },
  { key: "composition", titleKey: "studio.groupComposition" },
  { key: "negative", titleKey: "studio.groupNegative", negative: true },
];

const EMPTY_DICT_RESULTS: readonly TagEntry[] = [];

async function fetchCustomTagItems(q: string): Promise<readonly CustomTagEntry[]> {
  const res = await callOp("dictionary.customTags.list", {
    ...(q.trim() ? { query: q.trim() } : {}),
    limit: 60,
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export interface TagDiscoveryViewProps {
  readonly onInsertPositiveTags: (tags: readonly string[], sectionTitle?: string) => void;
  readonly onInsertNegativeTags: (tags: readonly string[]) => void;
  readonly onApplySceneTagGroups: (groups: SceneTagGroups) => void;
  readonly onCustomTagsChanged: () => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function TagDiscoveryView({
  onInsertPositiveTags,
  onInsertNegativeTags,
  onApplySceneTagGroups,
  onCustomTagsChanged,
  onNotify,
}: TagDiscoveryViewProps): React.JSX.Element {
  const { t } = useStudioText();
  const [sceneDecompose, setSceneDecompose] = useState<{
    description: string;
    decomposing: boolean;
    tagGroups: SceneTagGroups | null;
  }>({
    description: "",
    decomposing: false,
    tagGroups: null,
  });
  const [dictSearch, setDictSearch] = useState<{
    query: string;
    categoryFilter: "all" | number;
    hideNsfw: boolean;
    results: readonly TagEntry[];
  }>({
    query: "",
    categoryFilter: "all",
    hideNsfw: false,
    results: EMPTY_DICT_RESULTS,
  });
  const [customState, setCustomState] = useState<{
    query: string;
    items: readonly CustomTagEntry[];
  }>({
    query: "",
    items: [],
  });
  const [newCustomForm, setNewCustomForm] = useState({
    tag: "",
    zh: "",
    category: "0",
  });
  const [llmForm, setLlmForm] = useState<{
    loaded: boolean;
    saving: boolean;
    testing: boolean;
    enabled: boolean;
    endpoint: string;
    model: string;
    apiKey: string;
    hasApiKey: boolean;
  }>({
    loaded: false,
    saving: false,
    testing: false,
    enabled: false,
    endpoint: "",
    model: "",
    apiKey: "",
    hasApiKey: false,
  });

  const { description, decomposing, tagGroups } = sceneDecompose;
  const { query: dictQuery, categoryFilter, hideNsfw } = dictSearch;
  const cleanDictQuery = dictQuery.trim();
  const dictResults = cleanDictQuery ? dictSearch.results : EMPTY_DICT_RESULTS;

  useEffect(() => {
    let cancelled = false;
    void fetchCustomTagItems(customState.query)
      .then((items) => {
        if (!cancelled) setCustomState((prev) => ({ ...prev, items }));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [customState.query]);

  useEffect(() => {
    if (!cleanDictQuery) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void callOp("dictionary.search", {
        query: cleanDictQuery,
        ...(categoryFilter !== "all" ? { category: categoryFilter } : {}),
        limit: 48,
        hideNsfw,
      })
        .then((res) => {
          if (!cancelled) {
            setDictSearch((prev) => ({
              ...prev,
              results: Array.isArray(res?.items) ? res.items : EMPTY_DICT_RESULTS,
            }));
          }
        })
        .catch(() => {
          if (!cancelled) setDictSearch((prev) => ({ ...prev, results: EMPTY_DICT_RESULTS }));
        });
    }, 95);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [categoryFilter, cleanDictQuery, hideNsfw]);

  const handleLoadLlmSettings = async () => {
    try {
      const cfg = await callOp("llm.settings.get", {});
      if (cfg && typeof cfg === "object") {
        setLlmForm((prev) => ({
          ...prev,
          loaded: true,
          enabled: Boolean(cfg.enabled),
          endpoint: typeof cfg.endpoint === "string" ? cfg.endpoint : "",
          model: typeof cfg.model === "string" ? cfg.model : "",
          hasApiKey: Boolean(cfg.hasApiKey),
          apiKey: "",
        }));
      }
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleSaveLlmSettings = async () => {
    setLlmForm((prev) => ({ ...prev, saving: true }));
    try {
      const updated = await callOp("llm.settings.update", {
        enabled: llmForm.enabled,
        endpoint: llmForm.endpoint.trim(),
        model: llmForm.model.trim(),
        ...(llmForm.apiKey.trim() ? { apiKey: llmForm.apiKey.trim() } : {}),
      });
      setLlmForm((prev) => ({
        ...prev,
        saving: false,
        loaded: true,
        enabled: Boolean(updated?.enabled ?? prev.enabled),
        endpoint: typeof updated?.endpoint === "string" ? updated.endpoint : prev.endpoint,
        model: typeof updated?.model === "string" ? updated.model : prev.model,
        hasApiKey: Boolean(updated?.hasApiKey ?? (prev.hasApiKey || Boolean(prev.apiKey.trim()))),
        apiKey: "",
      }));
      onNotify(t("studio.llmSettingsSaved"));
    } catch (err) {
      setLlmForm((prev) => ({ ...prev, saving: false }));
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleTestLlmConnection = async () => {
    setLlmForm((prev) => ({ ...prev, testing: true }));
    try {
      const res = await callOp("llm.testConnection", {
        ...(llmForm.endpoint.trim() ? { endpoint: llmForm.endpoint.trim() } : {}),
        ...(llmForm.model.trim() ? { model: llmForm.model.trim() } : {}),
        ...(llmForm.apiKey.trim() ? { apiKey: llmForm.apiKey.trim() } : {}),
      });
      if (res?.ok) {
        onNotify(t("llm.testOk", { model: res.model || llmForm.model }));
      } else {
        onNotify(t("llm.testFail"), "error");
      }
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setLlmForm((prev) => ({ ...prev, testing: false }));
    }
  };

  const handleSceneToTags = async () => {
    const clean = description.trim();
    if (!clean) {
      onNotify(t("studio.describeSceneFirst"), "error");
      return;
    }
    setSceneDecompose((prev) => ({ ...prev, decomposing: true }));
    try {
      const groups = await callOp("studio.sceneToTags", { description: clean });
      setSceneDecompose((prev) => ({ ...prev, tagGroups: groups }));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setSceneDecompose((prev) => ({ ...prev, decomposing: false }));
    }
  };

  const guarded = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleUpsertCustomTag = () =>
    guarded(async () => {
      const tag = newCustomForm.tag.trim();
      if (!tag) return;
      await callOp("dictionary.customTags.upsert", {
        tag,
        category: Number(newCustomForm.category) || 0,
        ...(newCustomForm.zh.trim() ? { zh: newCustomForm.zh.trim() } : {}),
        whitelisted: true,
      });
      setNewCustomForm((prev) => ({ ...prev, tag: "", zh: "" }));
      const items = await fetchCustomTagItems(customState.query).catch(() => customState.items);
      setCustomState((prev) => ({ ...prev, items }));
      onCustomTagsChanged();
      onNotify(t("studio.tagAllowlisted", { tag }));
    });

  const handleDeleteCustomTag = (tag: string) =>
    guarded(async () => {
      await callOp("dictionary.customTags.delete", { tag });
      const items = await fetchCustomTagItems(customState.query).catch(() => customState.items);
      setCustomState((prev) => ({ ...prev, items }));
      onCustomTagsChanged();
    });

  return (
    <div className="studio-subview-scroll">
      <section className="studio-panel-card">
        <div className="studio-panel-card__head">
          <div className="studio-panel-card__title">
            <Sparkles className="h-4 w-4 text-[var(--geist-blue)]" />
            <span>{t("studio.sceneToTags")}</span>
          </div>
          <span className="studio-empty-hint">{t("studio.sceneToTagsHelp")}</span>
        </div>
        <textarea
          rows={3}
          value={description}
          onChange={(e) => setSceneDecompose((prev) => ({ ...prev, description: e.target.value }))}
          placeholder={t("studio.sceneToTagsExample")}
          aria-label={t("studio.sceneToTags")}
          className="studio-textarea"
        />
        <div className="studio-panel-card__actions">
          <Button
            size="sm"
            variant="primary"
            shape="pill"
            disabled={decomposing}
            onClick={() => void handleSceneToTags()}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{decomposing ? t("studio.matchingTags") : t("studio.generateTagGroups")}</span>
          </Button>
          {tagGroups ? (
            <Button size="sm" variant="secondary" onClick={() => onApplySceneTagGroups(tagGroups)}>
              <Check className="h-3.5 w-3.5" />
              <span>{t("studio.importIntoScene")}</span>
            </Button>
          ) : null}
        </div>

        <Disclosure
          defaultOpen={false}
          onOpenChange={(open) => {
            if (open && !llmForm.loaded) {
              void handleLoadLlmSettings();
            }
          }}
          title={t("studio.llmSettings")}
        >
          <div className="space-y-2.5 pt-1">
            <div className="flex items-center justify-between text-xs">
              <span>{t("studio.enableLlm")}</span>
              <Switch
                checked={llmForm.enabled}
                onCheckedChange={(enabled) => setLlmForm((prev) => ({ ...prev, enabled }))}
                aria-label={t("studio.enableLlm")}
              />
            </div>
            <div className="studio-llm-grid">
              <Input
                value={llmForm.endpoint}
                onChange={(e) => setLlmForm((prev) => ({ ...prev, endpoint: e.target.value }))}
                placeholder={t("studio.llmEndpointPlaceholder")}
                aria-label={t("llm.endpoint")}
                className="font-mono text-xs"
              />
              <Input
                value={llmForm.model}
                onChange={(e) => setLlmForm((prev) => ({ ...prev, model: e.target.value }))}
                placeholder={t("studio.modelPlaceholder")}
                aria-label={t("llm.model")}
                className="font-mono text-xs"
              />
              <Input
                type="password"
                value={llmForm.apiKey}
                onChange={(e) => setLlmForm((prev) => ({ ...prev, apiKey: e.target.value }))}
                placeholder={
                  llmForm.hasApiKey
                    ? t("llm.apiKeySavedPlaceholder")
                    : t("llm.apiKeyEmptyPlaceholder")
                }
                aria-label={t("llm.apiKey")}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={llmForm.saving}
                onClick={() => void handleSaveLlmSettings()}
              >
                <Save className="h-3.5 w-3.5" />
                <span>{llmForm.saving ? t("studio.saving") : t("studio.saveConfig")}</span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={llmForm.testing}
                onClick={() => void handleTestLlmConnection()}
              >
                <PlugZap className="h-3.5 w-3.5" />
                <span>{llmForm.testing ? t("studio.testing") : t("studio.testConnection")}</span>
              </Button>
            </div>
          </div>
        </Disclosure>

        {tagGroups ? (
          <div className="studio-tag-groups-result">
            {SCENE_GROUP_SPECS.map((spec) => {
              const items = tagGroups[spec.key];
              if (!items || items.length === 0) return null;
              const groupTitle = t(spec.titleKey);
              return (
                <div key={spec.key} className="studio-tag-group-row">
                  <div className="studio-tag-group-row__head">
                    <span className="font-semibold">{groupTitle}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const formatted = items.map((item) => item.replace(/_/g, " "));
                        if (spec.negative) onInsertNegativeTags(formatted);
                        else onInsertPositiveTags(formatted, groupTitle);
                      }}
                      className="studio-link-btn"
                    >
                      {t("studio.insertGroup")}
                    </button>
                  </div>
                  <div className="studio-section-card__tokens">
                    {items.map((tag) => {
                      const clean = tag.replace(/_/g, " ");
                      return (
                        <button
                          key={tag}
                          type="button"
                          onClick={() =>
                            spec.negative
                              ? onInsertNegativeTags([clean])
                              : onInsertPositiveTags([clean], groupTitle)
                          }
                          className="studio-discover-chip"
                        >
                          <Plus className="h-3 w-3 text-[var(--geist-blue)]" />
                          <span className="font-mono">{clean}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>

      <section className="studio-panel-card">
        <div className="studio-panel-card__head">
          <span className="studio-panel-card__title">{t("studio.offlineDictionary")}</span>
          <div className="inline-flex items-center gap-1.5 text-xs">
            <span>{t("studio.hideNsfwTags")}</span>
            <Switch
              checked={hideNsfw}
              onCheckedChange={(next) => setDictSearch((prev) => ({ ...prev, hideNsfw: next }))}
              aria-label={t("studio.hideNsfwTags")}
            />
          </div>
        </div>
        <div className="studio-dict-toolbar">
          <div className="min-w-[220px] flex-1">
            <SearchInput
              value={dictQuery}
              onValueChange={(query) => setDictSearch((prev) => ({ ...prev, query }))}
              placeholder={t("studio.dictionarySearch")}
            />
          </div>
          <div className="studio-dict-cats">
            {DICT_CATEGORIES.map((cat) => (
              <button
                key={String(cat.id)}
                type="button"
                onClick={() => setDictSearch((prev) => ({ ...prev, categoryFilter: cat.id }))}
                className={cn(
                  "studio-cat-pill",
                  categoryFilter === cat.id && "studio-cat-pill--active",
                )}
              >
                {t(cat.key)}
              </button>
            ))}
          </div>
        </div>
        {dictResults.length > 0 ? (
          <div className="studio-section-card__tokens">
            {dictResults.map((hit) => {
              const formatted = hit.tag.replace(/_/g, " ");
              return (
                <button
                  key={hit.tag}
                  type="button"
                  onClick={() => onInsertPositiveTags([formatted])}
                  className="studio-discover-chip"
                >
                  <Plus className="h-3 w-3 text-[var(--geist-blue)]" />
                  <span className="font-mono">{hit.redacted ? "•••" : formatted}</span>
                  {hit.zh && !hit.redacted ? (
                    <span className="studio-token-chip__zh">{hit.zh}</span>
                  ) : null}
                  {hit.count > 0 ? (
                    <span className="studio-discover-chip__count">
                      {formatTagPostCount(hit.count)}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="studio-empty-hint">{t("studio.dictionaryEmpty")}</div>
        )}
      </section>

      <section className="studio-panel-card">
        <div className="studio-panel-card__head">
          <div className="studio-panel-card__title">
            <BookMarked className="h-4 w-4 text-[var(--geist-blue)]" />
            <span>{t("studio.customTagsTitle")}</span>
          </div>
          <div className="w-52">
            <SearchInput
              value={customState.query}
              onValueChange={(query) => setCustomState((prev) => ({ ...prev, query }))}
              placeholder={t("studio.filterCustomTags")}
            />
          </div>
        </div>
        <div className="studio-custom-tag-form">
          <Input
            value={newCustomForm.tag}
            onChange={(e) => setNewCustomForm((prev) => ({ ...prev, tag: e.target.value }))}
            placeholder={t("studio.customTagPlaceholder")}
            aria-label={t("studio.customTagNameAria")}
            className="font-mono text-xs"
          />
          <Input
            value={newCustomForm.zh}
            onChange={(e) => setNewCustomForm((prev) => ({ ...prev, zh: e.target.value }))}
            placeholder={t("studio.customTagGlossPlaceholder")}
            aria-label={t("studio.customTagGlossAria")}
            className="text-xs"
          />
          <Select
            value={newCustomForm.category}
            onValueChange={(category) => setNewCustomForm((prev) => ({ ...prev, category }))}
          >
            <SelectTrigger className="w-32" aria-label={t("studio.tag")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">{t("studio.generalTags")}</SelectItem>
              <SelectItem value="4">{t("studio.characterTags")}</SelectItem>
              <SelectItem value="1">{t("studio.artistTags")}</SelectItem>
              <SelectItem value="3">{t("studio.copyrightTags")}</SelectItem>
              <SelectItem value="5">{t("studio.metaTags")}</SelectItem>
            </SelectContent>
          </Select>
          <Button size="sm" variant="secondary" onClick={() => void handleUpsertCustomTag()}>
            <Plus className="h-3.5 w-3.5" />
            <span>{t("common.add")}</span>
          </Button>
        </div>
        {customState.items.length > 0 ? (
          <div className="studio-section-card__tokens">
            {customState.items.map((item) => (
              <span key={item.tag} className="studio-shared-token">
                <button
                  type="button"
                  onClick={() => onInsertPositiveTags([item.tag.replace(/_/g, " ")])}
                  className="studio-shared-token__toggle"
                >
                  <span className="font-mono">{item.tag}</span>
                  {item.zh ? <span className="studio-token-chip__zh">{item.zh}</span> : null}
                </button>
                <button
                  type="button"
                  aria-label={t("studio.deleteCustomTagAria", { tag: item.tag })}
                  onClick={() => void handleDeleteCustomTag(item.tag)}
                  className="studio-shared-token__remove"
                >
                  <Trash2 className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
      </section>
    </div>
  );
}
