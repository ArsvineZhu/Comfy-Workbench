import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Filter, Plus, Save, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { mergeUniqueTags, splitTags } from "@/lib/tags";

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

export function LoraTagFilterBar({
  generalThreshold,
  extraBlacklist,
  keepTags,
  busy,
  onUpdateConfig,
}: LoraTagFilterBarProps) {
  const { t } = useI18n();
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
  const allFilterTags = useMemo(
    () => [...QUICK_BLACKLIST_TAGS, ...extraBlacklist, ...keepTags],
    [extraBlacklist, keepTags],
  );
  const getTagTranslation = useTagTranslations(allFilterTags, open);

  const addBlacklist = (items: string[]) => {
    const next = mergeUniqueTags(extraBlacklist, items);
    if (next.length !== extraBlacklist.length) {
      void onUpdateConfig({ extraBlacklist: next });
    }
  };

  const handleAddBlacklistInput = () => {
    const parsed = splitTags(blacklistInput, true);
    if (parsed.length === 0) {
      return;
    }
    setBlacklistInput("");
    addBlacklist(parsed);
  };

  const handleAddKeepInput = () => {
    const parsed = splitTags(keepInput, true);
    if (parsed.length === 0) {
      return;
    }
    setKeepInput("");
    const next = mergeUniqueTags(keepTags, parsed);
    if (next.length !== keepTags.length) {
      void onUpdateConfig({ keepTags: next });
    }
  };

  const handleSaveRules = () => {
    const patch: { generalThreshold?: number; extraBlacklist?: string[]; keepTags?: string[] } = {};
    if (thresholdValid && thresholdDirty) {
      patch.generalThreshold = Number(parsedThreshold.toFixed(2));
    }
    const pendingBlack = splitTags(blacklistInput, true);
    if (pendingBlack.length > 0) {
      patch.extraBlacklist = mergeUniqueTags(extraBlacklist, pendingBlack);
      setBlacklistInput("");
    }
    const pendingKeep = splitTags(keepInput, true);
    if (pendingKeep.length > 0) {
      patch.keepTags = mergeUniqueTags(keepTags, pendingKeep);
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
              <span className="text-xs font-semibold text-[var(--fg-primary)]">{t("lora.filter.title")}</span>
              <Badge variant="outline" className="tabular-mono">
                {t("lora.filter.threshold", { val: generalThreshold.toFixed(2) })}
              </Badge>
              <Badge variant={extraBlacklist.length > 0 ? "blue" : "outline"}>
                {t("lora.filter.excludeCount", { count: extraBlacklist.length })}
              </Badge>
              <Badge variant={keepTags.length > 0 ? "green" : "outline"}>
                {t("lora.filter.keepCount", { count: keepTags.length })}
              </Badge>
              <Badge variant="outline">{t("lora.filter.autoSkip")}</Badge>
            </div>
            <ChevronDown className={`h-4 w-4 text-[var(--fg-muted)] transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </CollapsibleTrigger>

        <CollapsibleContent>
          <CardContent className="pt-3 space-y-3 border-t border-[var(--border-hairline)] text-xs">
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-[11px] font-medium text-[var(--fg-secondary)]">
                    {t("lora.filter.blacklistTitle")}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {QUICK_BLACKLIST_TAGS.map((tag) => {
                      const added = extraBlacklist.includes(tag);
                      const tr = getTagTranslation(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          disabled={busy || added}
                          onClick={() => addBlacklist([tag])}
                          className="font-tag inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] px-1.5 py-0.5 text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] disabled:opacity-45 cursor-pointer"
                        >
                          <span>+ {tag}</span>
                          {tr?.chinese ? <span className="opacity-75">{tr.chinese}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex max-w-md gap-1.5">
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
                    placeholder={t("lora.filter.blacklistPlaceholder")}
                    className="h-7 text-[11px]"
                  />
                  <Button size="sm" variant="secondary" disabled={busy || !blacklistInput.trim()} onClick={handleAddBlacklistInput}>
                    <Plus className="h-3 w-3" />
                    {t("common.add")}
                  </Button>
                </div>

                <div className="flex flex-wrap gap-1">
                  {extraBlacklist.length === 0 ? (
                    <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.filter.blacklistEmpty")}</span>
                  ) : (
                    extraBlacklist.map((tag) => {
                      const tr = getTagTranslation(tag);
                      return (
                        <span
                          key={tag}
                          className="font-tag inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5"
                        >
                          <span className="font-medium text-[var(--fg-primary)]">{tag}</span>
                          {tr?.chinese ? <span className="text-[var(--fg-secondary)]">{tr.chinese}</span> : null}
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={tag}
                            onClick={() =>
                              void onUpdateConfig({ extraBlacklist: extraBlacklist.filter((item) => item !== tag) })
                            }
                            className="text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
                <span className="block text-[11px] font-medium text-[var(--fg-secondary)]">
                  {t("lora.filter.keepTitle")}
                </span>
                <div className="flex max-w-md gap-1.5">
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
                    placeholder={t("lora.filter.keepPlaceholder")}
                    className="h-7 text-[11px]"
                  />
                  <Button size="sm" variant="secondary" disabled={busy || !keepInput.trim()} onClick={handleAddKeepInput}>
                    <Plus className="h-3 w-3" />
                    {t("common.add")}
                  </Button>
                </div>

                <div className="flex flex-wrap gap-1">
                  {keepTags.length === 0 ? (
                    <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.filter.keepEmpty")}</span>
                  ) : (
                    keepTags.map((tag) => {
                      const tr = getTagTranslation(tag);
                      return (
                        <span
                          key={tag}
                          className="font-tag inline-flex items-center gap-1 rounded border border-[var(--geist-green)]/35 bg-[var(--geist-green-soft)] px-1.5 py-0.5 text-[var(--geist-green)]"
                        >
                          <span className="font-medium">{tag}</span>
                          {tr?.chinese ? <span className="opacity-80">{tr.chinese}</span> : null}
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={tag}
                            onClick={() => void onUpdateConfig({ keepTags: keepTags.filter((item) => item !== tag) })}
                            className="hover:text-[var(--fg-primary)] cursor-pointer"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11px] text-[var(--fg-secondary)]" htmlFor="lora-general-threshold">
                  {t("lora.filter.confidenceLabel")}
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
                <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.filter.confidenceHint")}</span>
              </div>

              <Button
                size="sm"
                variant={thresholdDirty ? "primary" : "secondary"}
                disabled={busy || (!thresholdDirty && !blacklistInput.trim() && !keepInput.trim()) || !thresholdValid}
                onClick={handleSaveRules}
              >
                <Save className="h-3.5 w-3.5" />
                {t("lora.filter.saveRules")}
              </Button>
            </div>
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  );
}
