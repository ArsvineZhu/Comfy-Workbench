import { useEffect, useState } from "react";
import { ChevronDown, Filter, Plus, Save, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";

const QUICK_BLACKLIST_TAGS = ["censored", "uncensored", "mosaic censoring", "bar censor"];

interface LoraTagFilterBarProps {
  generalThreshold: number;
  extraBlacklist: string[];
  keepTags: string[];
  busy: boolean;
  onUpdateConfig: (patch: {
    generalThreshold?: number;
    extraBlacklist?: string[];
    keepTags?: string[];
  }) => Promise<void> | void;
}

function parseInputTags(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((part) => part.trim().toLowerCase().replaceAll("_", " "))
    .filter(Boolean);
}

function mergeTags(existing: string[], additions: string[]): string[] {
  const seen = new Set(existing);
  const next = [...existing];
  for (const tag of additions) {
    if (!seen.has(tag)) {
      seen.add(tag);
      next.push(tag);
    }
  }
  return next;
}

export function LoraTagFilterBar({
  generalThreshold,
  extraBlacklist,
  keepTags,
  busy,
  onUpdateConfig,
}: LoraTagFilterBarProps) {
  const [open, setOpen] = useState(false);
  const [blacklistInput, setBlacklistInput] = useState("");
  const [keepInput, setKeepInput] = useState("");
  const [thresholdDraft, setThresholdDraft] = useState(generalThreshold.toFixed(2));

  useEffect(() => {
    setThresholdDraft(generalThreshold.toFixed(2));
  }, [generalThreshold]);

  const parsedThreshold = Number(thresholdDraft);
  const thresholdValid = Number.isFinite(parsedThreshold) && parsedThreshold >= 0.05 && parsedThreshold <= 0.95;
  const thresholdDirty = thresholdValid && Math.abs(parsedThreshold - generalThreshold) > 1e-4;

  const addBlacklist = (items: string[]) => {
    const next = mergeTags(extraBlacklist, items);
    if (next.length !== extraBlacklist.length) {
      void onUpdateConfig({ extraBlacklist: next });
    }
  };

  const handleAddBlacklistInput = () => {
    const parsed = parseInputTags(blacklistInput);
    if (parsed.length === 0) {
      return;
    }
    setBlacklistInput("");
    addBlacklist(parsed);
  };

  const handleAddKeepInput = () => {
    const parsed = parseInputTags(keepInput);
    if (parsed.length === 0) {
      return;
    }
    setKeepInput("");
    const next = mergeTags(keepTags, parsed);
    if (next.length !== keepTags.length) {
      void onUpdateConfig({ keepTags: next });
    }
  };

  const handleSaveRules = () => {
    const patch: { generalThreshold?: number; extraBlacklist?: string[]; keepTags?: string[] } = {};
    if (thresholdValid && thresholdDirty) {
      patch.generalThreshold = Number(parsedThreshold.toFixed(2));
    }
    const pendingBlack = parseInputTags(blacklistInput);
    if (pendingBlack.length > 0) {
      patch.extraBlacklist = mergeTags(extraBlacklist, pendingBlack);
      setBlacklistInput("");
    }
    const pendingKeep = parseInputTags(keepInput);
    if (pendingKeep.length > 0) {
      patch.keepTags = mergeTags(keepTags, pendingKeep);
      setKeepInput("");
    }
    if (Object.keys(patch).length > 0) {
      void onUpdateConfig(patch);
    }
  };

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <Card>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left hover:bg-[var(--bg-elevated)]/60 rounded-lg cursor-pointer"
          >
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Filter className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
              <span className="text-xs font-semibold text-[var(--fg-primary)]">标签过滤与黑名单</span>
              <Badge variant="outline" className="tabular-mono">
                阈值 {generalThreshold.toFixed(2)}
              </Badge>
              <Badge variant={extraBlacklist.length > 0 ? "blue" : "outline"}>排除 {extraBlacklist.length} 词</Badge>
              <Badge variant={keepTags.length > 0 ? "green" : "outline"}>保留 {keepTags.length} 词</Badge>
              <Badge variant="outline">自动跳过 meta 与 rating</Badge>
            </div>
            <ChevronDown className={`h-4 w-4 text-[var(--fg-muted)] transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </CollapsibleTrigger>

        <CollapsibleContent>
          <CardContent className="pt-3 space-y-3 border-t border-[var(--border-hairline)] text-xs">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-[11px] font-medium text-[var(--fg-secondary)]">全项目排除词</span>
                  <div className="flex flex-wrap gap-1">
                    {QUICK_BLACKLIST_TAGS.map((tag) => {
                      const added = extraBlacklist.includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          disabled={busy || added}
                          onClick={() => addBlacklist([tag])}
                          className="rounded border border-[var(--border-hairline)] px-1.5 py-0.5 text-[10px] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] disabled:opacity-45 cursor-pointer"
                        >
                          + {tag}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex gap-1.5">
                  <Input
                    value={blacklistInput}
                    disabled={busy}
                    onChange={(e) => setBlacklistInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddBlacklistInput();
                      }
                    }}
                    placeholder="输入全项目排除词，逗号分隔，回车添加"
                    className="h-7 text-[11px]"
                  />
                  <Button size="sm" variant="secondary" disabled={busy || !blacklistInput.trim()} onClick={handleAddBlacklistInput}>
                    <Plus className="h-3 w-3" />
                    添加
                  </Button>
                </div>

                <div className="flex flex-wrap gap-1">
                  {extraBlacklist.length === 0 ? (
                    <span className="text-[11px] text-[var(--fg-muted)]">暂无项目额外排除词</span>
                  ) : (
                    extraBlacklist.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px]"
                      >
                        <span>{tag}</span>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`移除排除词 ${tag}`}
                          onClick={() =>
                            void onUpdateConfig({ extraBlacklist: extraBlacklist.filter((t) => t !== tag) })
                          }
                          className="text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))
                  )}
                </div>
              </div>

              <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                <span className="block text-[11px] font-medium text-[var(--fg-secondary)]">强制保留词</span>
                <div className="flex gap-1.5">
                  <Input
                    value={keepInput}
                    disabled={busy}
                    onChange={(e) => setKeepInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddKeepInput();
                      }
                    }}
                    placeholder="输入强制保留词，可覆盖全局黑名单"
                    className="h-7 text-[11px]"
                  />
                  <Button size="sm" variant="secondary" disabled={busy || !keepInput.trim()} onClick={handleAddKeepInput}>
                    <Plus className="h-3 w-3" />
                    添加
                  </Button>
                </div>

                <div className="flex flex-wrap gap-1">
                  {keepTags.length === 0 ? (
                    <span className="text-[11px] text-[var(--fg-muted)]">暂无强制保留词</span>
                  ) : (
                    keepTags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 rounded border border-[var(--geist-green)]/35 bg-[var(--geist-green-soft)] px-1.5 py-0.5 text-[11px] text-[var(--geist-green)]"
                      >
                        <span>{tag}</span>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`移除保留词 ${tag}`}
                          onClick={() => void onUpdateConfig({ keepTags: keepTags.filter((t) => t !== tag) })}
                          className="hover:text-[var(--fg-primary)] cursor-pointer"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-[var(--fg-secondary)]" htmlFor="lora-general-threshold">
                  通用词置信度阈值
                </label>
                <Input
                  id="lora-general-threshold"
                  type="number"
                  min={0.1}
                  max={0.6}
                  step={0.02}
                  disabled={busy}
                  value={thresholdDraft}
                  onChange={(e) => setThresholdDraft(e.target.value)}
                  className="h-7 w-24 tabular-mono text-[11px]"
                />
                <span className="text-[11px] text-[var(--fg-muted)]">默认 0.26，调低至 0.20 可增加光影词检出</span>
              </div>

              <Button
                size="sm"
                variant={thresholdDirty ? "primary" : "secondary"}
                disabled={busy || (!thresholdDirty && !blacklistInput.trim() && !keepInput.trim()) || !thresholdValid}
                onClick={handleSaveRules}
              >
                <Save className="h-3.5 w-3.5" />
                保存过滤规则
              </Button>
            </div>
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
