import { useEffect, useMemo, useState } from "react";
import type {
  LlmConnectionTestResponse,
  LlmSettingsView,
  SceneToTagsResponse,
  UpdateLlmSettingsPayload,
} from "@comfy-workbench/protocol";
import { Check, Plus, Settings2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input, Textarea } from "@/components/ui/input";
import { SearchInput } from "@/components/ui/search-input";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";
import { useKeywordSearch } from "@/hooks/useKeywordSearch";
import { useShowTagTranslations } from "@/hooks/useTagTranslations";
import type { TagCategory } from "@/lib/dictionary";
import { formatTagCount } from "@/lib/tagNormalize";
import { errorMessage } from "@/lib/utils";
import { useI18n } from "@/i18n";

interface TagDiscoveryPanelProps {
  llmSettings: LlmSettingsView | null;
  onSaveLlmSettings: (patch: UpdateLlmSettingsPayload) => Promise<LlmSettingsView>;
  onTestLlm: () => Promise<LlmConnectionTestResponse>;
  onSceneToTags: (description: string, includeSensitive: boolean, useLlm: boolean) => Promise<SceneToTagsResponse>;
  onInsertTags: (tags: string[], targetTitle?: string) => void;
  onApplySceneGroups: (res: SceneToTagsResponse) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

const CATEGORIES = [
  { id: "all", label: "studio.allTags" },
  { id: "General", label: "studio.generalTags" },
  { id: "Character", label: "studio.characterTags" },
  { id: "Copyright", label: "studio.copyrightTags" },
  { id: "Artist", label: "studio.artistTags" },
  { id: "Meta", label: "studio.metaTags" },
] as const;

export function TagDiscoveryPanel({
  llmSettings,
  onSaveLlmSettings,
  onTestLlm,
  onSceneToTags,
  onInsertTags,
  onApplySceneGroups,
  onNotify,
}: TagDiscoveryPanelProps) {
  const { t } = useI18n();
  const showZh = useShowTagTranslations();
  const [description, setDescription] = useState("");
  const [useLlm, setUseLlm] = useState(true);
  const [includeSensitive, setIncludeSensitive] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState<SceneToTagsResponse | null>(null);

  const [baseUrl, setBaseUrl] = useState(llmSettings?.baseUrl ?? "");
  const [model, setModel] = useState(llmSettings?.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [llmEnabled, setLlmEnabled] = useState(llmSettings?.enabled ?? false);
  const [testing, setTesting] = useState(false);

  const [dictQuery, setDictQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<TagCategory | "all">("all");
  const categories = useMemo(
    () => (categoryFilter === "all" ? undefined : [categoryFilter]),
    [categoryFilter],
  );
  const dictHits = useKeywordSearch(dictQuery, { limit: 50, debounceMs: 100, categories });

  useEffect(() => {
    if (llmSettings) {
      setBaseUrl(llmSettings.baseUrl);
      setModel(llmSettings.model);
      setLlmEnabled(llmSettings.enabled);
    }
  }, [llmSettings]);

  const handleDecompose = async () => {
    if (!description.trim()) {
      onNotify(t("studio.describeSceneFirst"), "error");
      return;
    }
    setGenerating(true);
    try {
      const res = await onSceneToTags(description.trim(), includeSensitive, useLlm);
      setResult(res);
      if (res.fallbackReason) {
        onNotify(t("studio.offlineFallback", { reason: res.fallbackReason }));
      }
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
            <Sparkles className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("studio.sceneToTags")}</span>
            <InfoTip text={t("studio.sceneToTagsHelp")} />
          </div>
          <div className="flex items-center gap-3 text-[11px] text-[var(--fg-secondary)]">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <Switch checked={useLlm} onCheckedChange={setUseLlm} />
              <span>{t("studio.preferLlm")}</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <Switch checked={includeSensitive} onCheckedChange={setIncludeSensitive} />
              <span>{t("studio.allowAdultTags")}</span>
            </label>
          </div>
        </div>

        <Textarea
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t("studio.sceneToTagsExample")}
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button size="sm" variant="primary" shape="pill" disabled={generating} onClick={() => void handleDecompose()}>
            <Sparkles className="h-3.5 w-3.5" />
            {generating ? t("studio.matchingTags") : t("studio.generateTagGroups")}
          </Button>
          {result ? (
            <Button size="sm" variant="secondary" onClick={() => onApplySceneGroups(result)}>
              <Check className="h-3.5 w-3.5" />
              {t("studio.importIntoScene")}
            </Button>
          ) : null}
        </div>

        <Disclosure
          defaultOpen={false}
          title={
            <span className="inline-flex items-center gap-1.5 text-xs">
              <Settings2 className="h-3.5 w-3.5" />
              {t("studio.llmSettings")}
            </span>
          }
          badge={
            <span className="text-[11px] text-[var(--fg-muted)]">
              {llmSettings?.enabled ? llmSettings.model || t("studio.enabled") : t("studio.offlineMode")}
            </span>
          }
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2">
            <div className="sm:col-span-2 flex items-center justify-between text-xs">
              <span>{t("studio.enableLlm")}</span>
              <Switch checked={llmEnabled} onCheckedChange={setLlmEnabled} />
            </div>
            <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="Base URL (https://.../v1)" />
            <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder={t("studio.modelPlaceholder")} />
            <Input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={llmSettings?.hasApiKey ? t("studio.savedKey", { preview: llmSettings.apiKeyPreview }) : t("studio.apiKeyOptional")}
            />
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void onSaveLlmSettings({
                    enabled: llmEnabled,
                    baseUrl,
                    model,
                    ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                  }).then(() => setApiKey(""))
                }
              >
                {t("studio.saveConfig")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={testing}
                onClick={() => {
                  setTesting(true);
                  void onTestLlm()
                    .then((res) =>
                      onNotify(
                        `${res.message} (${res.latencyMs}ms)`,
                        res.ok ? "default" : "error",
                        res.ok ? undefined : `Model: ${res.model}\nLatency: ${res.latencyMs}ms\n${res.message}`,
                      ),
                    )
                    .catch((err) => onNotify(errorMessage(err), "error"))
                    .finally(() => setTesting(false));
                }}
              >
                {testing ? t("studio.testing") : t("studio.testConnection")}
              </Button>
            </div>
          </div>
        </Disclosure>

        {result ? (
          <div className="space-y-2.5 border-t border-[var(--border-hairline)] pt-3">
            {result.groups.map((grp) => (
              <div key={grp.groupKey} className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-[var(--fg-secondary)]">{grp.groupTitle}</span>
                  <button
                    type="button"
                    onClick={() =>
                      onInsertTags(
                        grp.items.map((i) => i.canonical.replaceAll("_", " ")),
                        grp.groupTitle,
                      )
                    }
                    className="text-[var(--geist-blue)] hover:underline cursor-pointer"
                  >
                    {t("studio.insertGroup")}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {grp.items.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => onInsertTags([m.canonical.replaceAll("_", " ")], grp.groupTitle)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:border-[var(--border-strong)] cursor-pointer"
                    >
                      <Plus className="h-3 w-3 text-[var(--geist-blue)]" />
                      <span className="font-mono">{m.canonical.replaceAll("_", " ")}</span>
                      {showZh && m.translation ? <span className="text-[10px] text-[var(--fg-muted)]">{m.translation}</span> : null}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)] space-y-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--fg-primary)]">
          <span>{t("studio.offlineDictionary")}</span>
          <InfoTip text={t("studio.dictionaryHelp")} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex-1 min-w-[200px]">
            <SearchInput value={dictQuery} onValueChange={setDictQuery} placeholder={t("studio.dictionarySearch")} />
          </div>
          <div className="flex flex-wrap gap-1">
            {CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategoryFilter(cat.id)}
                className={`rounded-full px-2.5 py-1 text-[11px] cursor-pointer border ${
                  categoryFilter === cat.id
                    ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-elevated)] text-[var(--fg-secondary)]"
                }`}
              >
                {t(cat.label)}
              </button>
            ))}
          </div>
        </div>

        {dictHits.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {dictHits.map((hit) => (
              <button
                key={hit.id}
                type="button"
                onClick={() => onInsertTags([hit.canonical.replaceAll("_", " ")])}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] hover:border-[var(--border-strong)] cursor-pointer"
              >
                <Plus className="h-3 w-3 text-[var(--geist-blue)]" />
                <span className="font-mono">{hit.canonical.replaceAll("_", " ")}</span>
                {showZh && hit.translation ? <span className="text-[10px] text-[var(--fg-muted)]">{hit.translation}</span> : null}
                {hit.aliasFrom ? (
                  <span className="text-[10px] text-[var(--fg-muted)]">≈ {hit.aliasFrom.replaceAll("_", " ")}</span>
                ) : null}
                <span className="text-[10px] tabular-mono text-[var(--fg-quaternary)]">{hit.category}</span>
                {hit.count > 0 ? (
                  <span className="text-[10px] tabular-mono text-[var(--fg-muted)]">{formatTagCount(hit.count)}</span>
                ) : null}
              </button>
            ))}
          </div>
        ) : (
          <div className="text-[11px] text-[var(--fg-muted)]">{t("studio.dictionaryEmpty")}</div>
        )}
      </div>
    </div>
  );
}
