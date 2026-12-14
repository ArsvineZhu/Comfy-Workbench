import { useEffect, useState } from "react";
import { BookMarked, Check, Plus, Sparkles, Trash2 } from "lucide-react";
import type { CustomTagEntry, SceneTagGroups, TagEntry } from "@comfy-workbench/protocol";
import { callOp } from "../../../infra/ipc";
import {
  Button, Input, SearchInput, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch, cn,
} from "../../../ui";
import { formatTagPostCount, formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";

const DICT_CATEGORIES: ReadonlyArray<{
  readonly id: "all" | number;
  readonly key: string;
  readonly en: string;
  readonly zh: string;
}> = [
  { id: "all", key: "studio.allTags", en: "All", zh: "全部" },
  { id: 0, key: "studio.generalTags", en: "General", zh: "通用" },
  { id: 4, key: "studio.characterTags", en: "Character", zh: "角色" },
  { id: 3, key: "studio.copyrightTags", en: "Series", zh: "作品" },
  { id: 1, key: "studio.artistTags", en: "Artist", zh: "画师" },
  { id: 5, key: "studio.metaTags", en: "Meta", zh: "元信息" },
];

const SCENE_GROUP_SPECS: ReadonlyArray<{
  readonly key: keyof SceneTagGroups;
  readonly enTitle: string;
  readonly zhTitle: string;
  readonly negative?: boolean;
}> = [
  { key: "triggers", enTitle: "Triggers", zhTitle: "触发词" },
  { key: "style", enTitle: "Style", zhTitle: "画风质量" },
  { key: "character", enTitle: "Character", zhTitle: "角色特征" },
  { key: "wardrobe", enTitle: "Wardrobe", zhTitle: "服装配饰" },
  { key: "pose", enTitle: "Action & Pose", zhTitle: "动作姿势" },
  { key: "environment", enTitle: "Environment", zhTitle: "场景布置" },
  { key: "lighting", enTitle: "Lighting & Atmosphere", zhTitle: "光线氛围" },
  { key: "composition", enTitle: "Composition & Framing", zhTitle: "景别构图" },
  { key: "negative", enTitle: "Negative", zhTitle: "负面词", negative: true },
];

const EMPTY_DICT_RESULTS: readonly TagEntry[] = [];

async function fetchCustomTagItems(q: string): Promise<readonly CustomTagEntry[]> {
  const res = await callOp("dictionary.customTags.list", {
    ...(q.trim() ? { query: q.trim() } : {}),
    limit: 60,
  });
  return res.items;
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
  const { locale, tr } = useStudioText();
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
          if (!cancelled) setDictSearch((prev) => ({ ...prev, results: res.items }));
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

  const handleSceneToTags = async () => {
    const clean = description.trim();
    if (!clean) {
      onNotify(tr("studio.describeSceneFirst", "Describe the scene you want to create"), "error");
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

  const handleUpsertCustomTag = async () => {
    const tag = newCustomForm.tag.trim();
    if (!tag) return;
    try {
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
      onNotify(tr("studio.tagAllowlisted", "Saved custom tag: {tag}", { tag }));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleDeleteCustomTag = async (tag: string) => {
    try {
      await callOp("dictionary.customTags.delete", { tag });
      const items = await fetchCustomTagItems(customState.query).catch(() => customState.items);
      setCustomState((prev) => ({ ...prev, items }));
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
            <span>{tr("studio.sceneToTags", "Scene description to tags")}</span>
          </div>
        </div>
        <textarea
          rows={3}
          value={description}
          onChange={(e) => setSceneDecompose((prev) => ({ ...prev, description: e.target.value }))}
          placeholder={tr("studio.sceneToTagsExample", "Example: A girl in a white shirt and pleated skirt looking back on a rooftop at sunset…")}
          className="studio-textarea"
        />
        <div className="studio-panel-card__actions">
          <Button size="sm" variant="primary" shape="pill" disabled={decomposing} onClick={() => void handleSceneToTags()}>
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {decomposing
                ? tr("studio.matchingTags", "Matching tags…")
                : tr("studio.generateTagGroups", "Generate tag groups")}
            </span>
          </Button>
          {tagGroups ? (
            <Button size="sm" variant="secondary" onClick={() => onApplySceneTagGroups(tagGroups)}>
              <Check className="h-3.5 w-3.5" />
              <span>{tr("studio.importIntoScene", "Import into the current scene")}</span>
            </Button>
          ) : null}
        </div>
        {tagGroups ? (
          <div className="studio-tag-groups-result">
            {SCENE_GROUP_SPECS.map((spec) => {
              const items = tagGroups[spec.key];
              if (!items || items.length === 0) return null;
              const groupTitle = locale === "zh-CN" ? spec.zhTitle : spec.enTitle;
              return (
                <div key={spec.key} className="studio-tag-group-row">
                  <div className="studio-tag-group-row__head">
                    <span className="font-semibold">{groupTitle}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const formatted = items.map((t) => t.replace(/_/g, " "));
                        if (spec.negative) onInsertNegativeTags(formatted);
                        else onInsertPositiveTags(formatted, groupTitle);
                      }}
                      className="studio-link-btn"
                    >
                      {tr("studio.insertGroup", "Insert whole group")}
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
                            spec.negative ? onInsertNegativeTags([clean]) : onInsertPositiveTags([clean], groupTitle)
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
          <span className="studio-panel-card__title">
            {tr("studio.offlineDictionary", "Offline English–Chinese dictionary")}
          </span>
          <div className="inline-flex items-center gap-1.5 text-xs">
            <span>Hide NSFW</span>
            <Switch
              checked={hideNsfw}
              onCheckedChange={(next) => setDictSearch((prev) => ({ ...prev, hideNsfw: next }))}
              aria-label="Hide NSFW"
            />
          </div>
        </div>
        <div className="studio-dict-toolbar">
          <div className="min-w-[220px] flex-1">
            <SearchInput
              value={dictQuery}
              onValueChange={(query) => setDictSearch((prev) => ({ ...prev, query }))}
              placeholder={tr("studio.dictionarySearch", "Search tags, aliases, artist handles, or Chinese glosses…")}
            />
          </div>
          <div className="studio-dict-cats">
            {DICT_CATEGORIES.map((cat) => (
              <button
                key={String(cat.id)}
                type="button"
                onClick={() => setDictSearch((prev) => ({ ...prev, categoryFilter: cat.id }))}
                className={cn("studio-cat-pill", categoryFilter === cat.id && "studio-cat-pill--active")}
              >
                {tr(cat.key, cat.en)}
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
                  {hit.zh && !hit.redacted ? <span className="studio-token-chip__zh">{hit.zh}</span> : null}
                  {hit.count > 0 ? (
                    <span className="studio-discover-chip__count">{formatTagPostCount(hit.count)}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="studio-empty-hint">
            {tr("studio.dictionaryEmpty", "Search for a tag, then click a result to add it to the scene.")}
          </div>
        )}
      </section>
      <section className="studio-panel-card">
        <div className="studio-panel-card__head">
          <div className="studio-panel-card__title">
            <BookMarked className="h-4 w-4 text-[var(--geist-blue)]" />
            <span>{tr("studio.allowlistTag", "Custom Tags & Whitelist")}</span>
          </div>
          <div className="w-52">
            <SearchInput
              value={customState.query}
              onValueChange={(query) => setCustomState((prev) => ({ ...prev, query }))}
              placeholder="Filter custom tags…"
            />
          </div>
        </div>
        <div className="studio-custom-tag-form">
          <Input
            value={newCustomForm.tag}
            onChange={(e) => setNewCustomForm((prev) => ({ ...prev, tag: e.target.value }))}
            placeholder="Custom trigger or artist tag…"
            aria-label="Custom tag name"
            className="font-mono text-xs"
          />
          <Input
            value={newCustomForm.zh}
            onChange={(e) => setNewCustomForm((prev) => ({ ...prev, zh: e.target.value }))}
            placeholder="中文备注 / Gloss (optional)"
            aria-label="Custom tag gloss"
            className="text-xs"
          />
          <Select
            value={newCustomForm.category}
            onValueChange={(category) => setNewCustomForm((prev) => ({ ...prev, category }))}
          >
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="0">General</SelectItem>
              <SelectItem value="4">Character</SelectItem>
              <SelectItem value="1">Artist</SelectItem>
              <SelectItem value="3">Series</SelectItem>
              <SelectItem value="5">Meta</SelectItem>
            </SelectContent>
          </Select>
          <Button size="sm" variant="secondary" onClick={() => void handleUpsertCustomTag()}>
            <Plus className="h-3.5 w-3.5" />
            <span>{tr("common.add", "Add")}</span>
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
                  aria-label={`Delete custom tag ${item.tag}`}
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
