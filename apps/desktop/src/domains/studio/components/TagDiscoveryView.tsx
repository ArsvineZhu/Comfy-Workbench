import { useEffect, useMemo, useState } from "react";
import { BookMarked, Check, PlugZap, Plus, Save, Sparkles, Trash2 } from "lucide-react";
import type { CustomTagEntry, SceneTagGroups, TagEntry } from "@comfy-workbench/protocol";
import type { MessageKey } from "../../../infra/i18n";
import { useOpMutation, useOpQuery } from "../../../infra/query";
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
  TagChip,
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
const EMPTY_CUSTOM_ITEMS: readonly CustomTagEntry[] = [];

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
  const [description, setDescription] = useState("");
  const [tagGroups, setTagGroups] = useState<SceneTagGroups | null>(null);
  const [dictSearch, setDictSearch] = useState<{
    query: string;
    debouncedQuery: string;
    categoryFilter: "all" | number;
    hideNsfw: boolean;
  }>({
    query: "",
    debouncedQuery: "",
    categoryFilter: "all",
    hideNsfw: false,
  });
  const [customQuery, setCustomQuery] = useState("");
  const [newCustomForm, setNewCustomForm] = useState({
    tag: "",
    zh: "",
    category: "0",
  });
  const [llmOpen, setLlmOpen] = useState(false);
  const [llmDraft, setLlmDraft] = useState<{
    initialized: boolean;
    enabled: boolean;
    endpoint: string;
    model: string;
    apiKey: string;
    hasApiKey: boolean;
  }>({
    initialized: false,
    enabled: false,
    endpoint: "",
    model: "gpt-4o-mini",
    apiKey: "",
    hasApiKey: false,
  });

  useEffect(() => {
    const clean = dictSearch.query.trim();
    if (!clean) return;
    const timer = setTimeout(() => {
      setDictSearch((prev) => ({ ...prev, debouncedQuery: clean }));
    }, 95);
    return () => clearTimeout(timer);
  }, [dictSearch.query]);

  const activeDictQuery = dictSearch.query.trim() ? dictSearch.debouncedQuery : "";

  const cleanCustomQuery = customQuery.trim();
  const customTagsQuery = useOpQuery("dictionary.customTags.list", {
    ...(cleanCustomQuery ? { query: cleanCustomQuery } : {}),
    limit: 60,
  });

  const dictSearchInput = useMemo(
    () => ({
      query: activeDictQuery,
      ...(dictSearch.categoryFilter !== "all" ? { category: dictSearch.categoryFilter } : {}),
      limit: 48,
      hideNsfw: dictSearch.hideNsfw,
    }),
    [activeDictQuery, dictSearch.categoryFilter, dictSearch.hideNsfw],
  );
  const dictResultsQuery = useOpQuery("dictionary.search", dictSearchInput, {
    enabled: Boolean(activeDictQuery),
  });

  const llmSettingsQuery = useOpQuery("llm.settings.get", {}, { enabled: llmOpen });
  if (llmSettingsQuery.data && !llmDraft.initialized) {
    const cfg = llmSettingsQuery.data;
    setLlmDraft({
      initialized: true,
      enabled: Boolean(cfg.enabled),
      endpoint: typeof cfg.endpoint === "string" ? cfg.endpoint : "",
      model: typeof cfg.model === "string" && cfg.model.trim() ? cfg.model : "gpt-4o-mini",
      hasApiKey: Boolean(cfg.hasApiKey),
      apiKey: "",
    });
  }

  const sceneToTagsMut = useOpMutation("studio.sceneToTags");
  const saveLlmMut = useOpMutation("llm.settings.update", {
    invalidateDomains: ["config", "workflows"],
  });
  const testLlmMut = useOpMutation("llm.testConnection");
  const upsertCustomMut = useOpMutation("dictionary.customTags.upsert", {
    invalidateDomains: ["dictionary", "studio"],
  });
  const deleteCustomMut = useOpMutation("dictionary.customTags.delete", {
    invalidateDomains: ["dictionary", "studio"],
  });

  const dictResults =
    activeDictQuery && Array.isArray(dictResultsQuery.data?.items)
      ? dictResultsQuery.data.items
      : EMPTY_DICT_RESULTS;
  const customItems = Array.isArray(customTagsQuery.data?.items)
    ? customTagsQuery.data.items
    : EMPTY_CUSTOM_ITEMS;

  const handleSaveLlmSettings = async () => {
    try {
      const updated = await saveLlmMut.mutateAsync({
        enabled: llmDraft.enabled,
        endpoint: llmDraft.endpoint.trim(),
        model: llmDraft.model.trim() || "gpt-4o-mini",
        ...(llmDraft.apiKey.trim() ? { apiKey: llmDraft.apiKey.trim() } : {}),
      });
      setLlmDraft((prev) => ({
        ...prev,
        initialized: true,
        enabled: Boolean(updated?.enabled ?? prev.enabled),
        endpoint: typeof updated?.endpoint === "string" ? updated.endpoint : prev.endpoint,
        model: typeof updated?.model === "string" ? updated.model : prev.model,
        hasApiKey: Boolean(updated?.hasApiKey ?? (prev.hasApiKey || Boolean(prev.apiKey.trim()))),
        apiKey: "",
      }));
      onNotify(t("studio.llmSettingsSaved"));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleTestLlmConnection = async () => {
    try {
      const res = await testLlmMut.mutateAsync({
        ...(llmDraft.endpoint.trim() ? { endpoint: llmDraft.endpoint.trim() } : {}),
        ...(llmDraft.model.trim() ? { model: llmDraft.model.trim() } : {}),
        ...(llmDraft.apiKey.trim() ? { apiKey: llmDraft.apiKey.trim() } : {}),
      });
      if (res?.ok) {
        onNotify(t("llm.testOk", { model: res.model || llmDraft.model }));
      } else {
        onNotify(t("llm.testFail"), "error");
      }
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleSceneToTags = async () => {
    const clean = description.trim();
    if (!clean) {
      onNotify(t("studio.describeSceneFirst"), "error");
      return;
    }
    try {
      const groups = await sceneToTagsMut.mutateAsync({ description: clean });
      setTagGroups(groups);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleUpsertCustomTag = async () => {
    const tag = newCustomForm.tag.trim();
    if (!tag) return;
    try {
      await upsertCustomMut.mutateAsync({
        tag,
        category: Number(newCustomForm.category) || 0,
        ...(newCustomForm.zh.trim() ? { zh: newCustomForm.zh.trim() } : {}),
        whitelisted: true,
      });
      setNewCustomForm((prev) => ({ ...prev, tag: "", zh: "" }));
      onCustomTagsChanged();
      onNotify(t("studio.tagAllowlisted", { tag }));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleDeleteCustomTag = async (tag: string) => {
    try {
      await deleteCustomMut.mutateAsync({ tag });
      onCustomTagsChanged();
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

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
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t("studio.sceneToTagsExample")}
          aria-label={t("studio.sceneToTags")}
          className="studio-textarea"
        />
        <div className="studio-panel-card__actions">
          <Button
            size="sm"
            variant="primary"
            shape="pill"
            disabled={sceneToTagsMut.isPending}
            onClick={() => void handleSceneToTags()}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {sceneToTagsMut.isPending ? t("studio.matchingTags") : t("studio.generateTagGroups")}
            </span>
          </Button>
          {tagGroups ? (
            <Button size="sm" variant="secondary" onClick={() => onApplySceneTagGroups(tagGroups)}>
              <Check className="h-3.5 w-3.5" />
              <span>{t("studio.importIntoScene")}</span>
            </Button>
          ) : null}
        </div>

        <Disclosure defaultOpen={false} onOpenChange={setLlmOpen} title={t("studio.llmSettings")}>
          <div className="space-y-2.5 pt-1">
            <div className="flex items-center justify-between text-xs">
              <span>{t("studio.enableLlm")}</span>
              <Switch
                checked={llmDraft.enabled}
                onCheckedChange={(enabled) => setLlmDraft((prev) => ({ ...prev, enabled }))}
                aria-label={t("studio.enableLlm")}
              />
            </div>
            <div className="studio-llm-grid">
              <Input
                value={llmDraft.endpoint}
                onChange={(e) => setLlmDraft((prev) => ({ ...prev, endpoint: e.target.value }))}
                placeholder={t("studio.llmEndpointPlaceholder")}
                aria-label={t("llm.endpoint")}
                className="font-mono text-xs"
              />
              <Input
                value={llmDraft.model}
                onChange={(e) => setLlmDraft((prev) => ({ ...prev, model: e.target.value }))}
                placeholder={t("studio.modelPlaceholder")}
                aria-label={t("llm.model")}
                className="font-mono text-xs"
              />
              <Input
                type="password"
                value={llmDraft.apiKey}
                onChange={(e) => setLlmDraft((prev) => ({ ...prev, apiKey: e.target.value }))}
                placeholder={
                  llmDraft.hasApiKey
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
                disabled={saveLlmMut.isPending}
                onClick={() => void handleSaveLlmSettings()}
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saveLlmMut.isPending ? t("studio.saving") : t("studio.saveConfig")}</span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={testLlmMut.isPending}
                onClick={() => void handleTestLlmConnection()}
              >
                <PlugZap className="h-3.5 w-3.5" />
                <span>
                  {testLlmMut.isPending ? t("studio.testing") : t("studio.testConnection")}
                </span>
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
                        <TagChip
                          key={tag}
                          label={clean}
                          tone={spec.negative ? "negative" : "default"}
                          leading={<Plus className="h-3 w-3 text-[var(--geist-blue)]" />}
                          onClick={() =>
                            spec.negative
                              ? onInsertNegativeTags([clean])
                              : onInsertPositiveTags([clean], groupTitle)
                          }
                        />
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
              checked={dictSearch.hideNsfw}
              onCheckedChange={(hideNsfw) => setDictSearch((prev) => ({ ...prev, hideNsfw }))}
              aria-label={t("studio.hideNsfwTags")}
            />
          </div>
        </div>
        <div className="studio-dict-toolbar">
          <div className="min-w-[220px] flex-1">
            <SearchInput
              value={dictSearch.query}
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
                  dictSearch.categoryFilter === cat.id && "studio-cat-pill--active",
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
                <TagChip
                  key={hit.tag}
                  label={formatted}
                  zh={hit.zh}
                  redacted={hit.redacted}
                  leading={<Plus className="h-3 w-3 text-[var(--geist-blue)]" />}
                  meta={hit.count > 0 ? formatTagPostCount(hit.count) : undefined}
                  onClick={() => onInsertPositiveTags([formatted])}
                />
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
              value={customQuery}
              onValueChange={setCustomQuery}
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
          <Button
            size="sm"
            variant="secondary"
            disabled={upsertCustomMut.isPending}
            onClick={() => void handleUpsertCustomTag()}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t("common.add")}</span>
          </Button>
        </div>
        {customItems.length > 0 ? (
          <div className="studio-section-card__tokens">
            {customItems.map((item) => (
              <TagChip
                key={item.tag}
                label={item.tag}
                zh={item.zh}
                onLabelClick={() => onInsertPositiveTags([item.tag.replace(/_/g, " ")])}
                trailing={
                  <button
                    type="button"
                    aria-label={t("studio.deleteCustomTagAria", { tag: item.tag })}
                    onClick={() => void handleDeleteCustomTag(item.tag)}
                    className="studio-shared-token__remove"
                  >
                    <Trash2 className="h-2.5 w-2.5" />
                  </button>
                }
              />
            ))}
          </div>
        ) : null}
      </section>
    </div>
  );
}
