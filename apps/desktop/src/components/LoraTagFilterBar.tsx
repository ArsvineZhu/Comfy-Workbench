import { useEffect, useMemo, useState } from "react";
import { Filter, Plus, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ExpandableField } from "@/components/ui/expandable-field";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { NEUTRAL_TAG_PILL_CLASS, NSFW_TAG_PILL_CLASS } from "@/lib/tagGroups";
import { mergeUniqueTags, splitTags } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";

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
  const getTagTranslation = useTagTranslations(allFilterTags, true);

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
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Filter className="h-3.5 w-3.5 text-[var(--fg-secondary)] shrink-0" />
          <CardTitle>{t("lora.filter.title")}</CardTitle>
        </div>
        <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.filter.autoSkip")}</span>
      </CardHeader>

      <CardContent className="pt-3 space-y-3 text-xs">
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
                    className={cn(
                      "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5 disabled:opacity-45 cursor-pointer",
                      tr?.isNsfw
                        ? NSFW_TAG_PILL_CLASS
                        : "border-[var(--border-hairline)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    <span>+ {tag}</span>
                    {tr?.chinese ? <span className="opacity-75">{tr.chinese}</span> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <ExpandableField label={t("lora.filter.blacklistTitle")} disabled={busy}>
            <div className="flex gap-1.5">
              <Input
                value={blacklistInput}
                disabled={busy}
                onChange={(e) => setBlacklistInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddBlacklistInput();
                  }
                }}
                placeholder={t("lora.filter.blacklistPlaceholder")}
                className="h-7 flex-1 text-[11px]"
              />
              <Button size="sm" variant="secondary" disabled={busy || !blacklistInput.trim()} onClick={handleAddBlacklistInput}>
                <Plus className="h-3 w-3" />
                {t("common.add")}
              </Button>
            </div>
          </ExpandableField>

          <div className="flex flex-wrap gap-1">
            {extraBlacklist.length === 0 ? (
              <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.filter.blacklistEmpty")}</span>
            ) : (
              extraBlacklist.map((tag) => {
                const tr = getTagTranslation(tag);
                return (
                  <span
                    key={tag}
                    className={cn(
                      "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5",
                      tr?.isNsfw ? NSFW_TAG_PILL_CLASS : NEUTRAL_TAG_PILL_CLASS,
                    )}
                  >
                    <span className="font-medium">{tag}</span>
                    {tr?.chinese ? (
                      <span className={tr?.isNsfw ? "opacity-80" : "text-[var(--fg-secondary)]"}>{tr.chinese}</span>
                    ) : null}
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
          <ExpandableField label={t("lora.filter.keepTitle")} disabled={busy}>
            <div className="flex gap-1.5">
              <Input
                value={keepInput}
                disabled={busy}
                onChange={(e) => setKeepInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddKeepInput();
                  }
                }}
                placeholder={t("lora.filter.keepPlaceholder")}
                className="h-7 flex-1 text-[11px]"
              />
              <Button size="sm" variant="secondary" disabled={busy || !keepInput.trim()} onClick={handleAddKeepInput}>
                <Plus className="h-3 w-3" />
                {t("common.add")}
              </Button>
            </div>
          </ExpandableField>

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
              className="h-7 w-20 tabular-mono text-[11px]"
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
    </Card>
  );
}
