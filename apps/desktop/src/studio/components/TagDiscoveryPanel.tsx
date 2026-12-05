import { useEffect, useMemo, useState } from "react";
import { Check, Plus, Settings2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input, Textarea } from "@/components/ui/input";
import { SearchInput } from "@/components/ui/search-input";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";
import { useKeywordSearch } from "@/hooks/useKeywordSearch";
import { useShowTagTranslations } from "@/hooks/useTagTranslations";
import { formatTagCount } from "@/lib/tagNormalize";
import { errorMessage } from "@/lib/utils";
import type {
  LlmSettingsPatch,
  LlmSettingsPublic,
  SceneToTagsResponse,
  TagCategory,
} from "@/studio/contracts/intelligence";

interface TagDiscoveryPanelProps {
  llmSettings: LlmSettingsPublic | null;
  onSaveLlmSettings: (patch: LlmSettingsPatch) => Promise<LlmSettingsPublic>;
  onTestLlm: () => Promise<{ ok: boolean; latencyMs: number; message: string }>;
  onSceneToTags: (description: string, includeSensitive: boolean, useLlm: boolean) => Promise<SceneToTagsResponse>;
  onInsertTags: (tags: string[], targetTitle?: string) => void;
  onApplySceneGroups: (res: SceneToTagsResponse) => void;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

const CATEGORIES: Array<{ id: TagCategory | "all"; label: string }> = [
  { id: "all", label: "全部" },
  { id: "General", label: "通用" },
  { id: "Character", label: "角色" },
  { id: "Copyright", label: "作品" },
  { id: "Artist", label: "画师" },
  { id: "Meta", label: "元信息" },
];

export function TagDiscoveryPanel({
  llmSettings,
  onSaveLlmSettings,
  onTestLlm,
  onSceneToTags,
  onInsertTags,
  onApplySceneGroups,
  onNotify,
}: TagDiscoveryPanelProps) {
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
      onNotify("请先描述想要绘制的画面", "error");
      return;
    }
    setGenerating(true);
    try {
      const res = await onSceneToTags(description.trim(), includeSensitive, useLlm);
      setResult(res);
      if (res.fallbackReason) {
        onNotify(`LLM 不可用已降级离线匹配: ${res.fallbackReason}`);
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
            <span>自然语言配词</span>
            <InfoTip text="优先使用 OpenAI 兼容接口智能拆词，未配置时自动回退离线词库匹配" />
          </div>
          <div className="flex items-center gap-3 text-[11px] text-[var(--fg-secondary)]">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <Switch checked={useLlm} onCheckedChange={setUseLlm} />
              <span>优先 LLM</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <Switch checked={includeSensitive} onCheckedChange={setIncludeSensitive} />
              <span>允许成人词</span>
            </label>
          </div>
        </div>

        <Textarea
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="例如：黄昏夕阳下的少女，白衬衫配百褶短裙，站在天台逆光回头看向镜头，画面不要多余路人…"
        />

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button size="sm" variant="primary" shape="pill" disabled={generating} onClick={() => void handleDecompose()}>
            <Sparkles className="h-3.5 w-3.5" />
            {generating ? "拆解匹配中…" : "生成分组词条"}
          </Button>
          {result ? (
            <Button size="sm" variant="secondary" onClick={() => onApplySceneGroups(result)}>
              <Check className="h-3.5 w-3.5" />
              一键导入当前场景
            </Button>
          ) : null}
        </div>

        <Disclosure
          defaultOpen={false}
          title={
            <span className="inline-flex items-center gap-1.5 text-xs">
              <Settings2 className="h-3.5 w-3.5" />
              OpenAI 兼容接口设置
            </span>
          }
          badge={
            <span className="text-[11px] text-[var(--fg-muted)]">
              {llmSettings?.enabled ? llmSettings.model || "已启用" : "离线模式"}
            </span>
          }
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2">
            <div className="sm:col-span-2 flex items-center justify-between text-xs">
              <span>启用 OpenAI 兼容接口进行场景拆词</span>
              <Switch checked={llmEnabled} onCheckedChange={setLlmEnabled} />
            </div>
            <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="Base URL (https://.../v1)" />
            <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="模型名 (如 gpt-4o-mini)" />
            <Input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={llmSettings?.hasApiKey ? `已保存密钥 (${llmSettings.apiKeyPreview})` : "API Key (可留空)"}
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
                保存配置
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={testing}
                onClick={() => {
                  setTesting(true);
                  void onTestLlm()
                    .then((res) => onNotify(`${res.message} (${res.latencyMs}ms)`))
                    .catch((err) => onNotify(errorMessage(err), "error"))
                    .finally(() => setTesting(false));
                }}
              >
                {testing ? "测试中…" : "测试连通性"}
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
                    整组插入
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
          <span>离线中英词典</span>
          <InfoTip text="内置约 15.5 万条中英词条，支持多词组合、@画师与别名检索" />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex-1 min-w-[200px]">
            <SearchInput value={dictQuery} onValueChange={setDictQuery} placeholder="输入英文词、多词组合、@画师、别名或中文释义…" />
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
                {cat.label}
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
          <div className="text-[11px] text-[var(--fg-muted)]">输入关键词即时检索，点击词条插入当前场景。</div>
        )}
      </div>
    </div>
  );
}
