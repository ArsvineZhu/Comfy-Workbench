import { useMemo, useState } from "react";
import { Ban, ChevronDown, Copy, X } from "lucide-react";
import type { TagGroupId } from "@comfy-workbench/protocol";
import type { TagTranslationEntry } from "@/api/vision";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useI18n } from "@/i18n";
import {
  NEUTRAL_TAG_PILL_CLASS,
  NSFW_TAG_PILL_CLASS,
  TAG_GROUP_LABEL_KEYS,
  TAG_GROUP_ORDER,
  resolveTagGroup,
} from "@/lib/tagGroups";
import { cn } from "@/lib/utils";

interface LoraCaptionTagListProps {
  draftTags: string[];
  autoTags?: string[];
  disabled: boolean;
  getTagTranslation: (tag: string) => TagTranslationEntry | undefined;
  onRemoveTag: (originalIndex: number) => void;
  onBlacklistTag: (tag: string, originalIndex: number) => void;
  onCopyCaption?: (mode: "all" | "original") => void;
}

export function LoraCaptionTagList({
  draftTags,
  autoTags = [],
  disabled,
  getTagTranslation,
  onRemoveTag,
  onBlacklistTag,
  onCopyCaption,
}: LoraCaptionTagListProps) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<"grouped" | "flat">("grouped");

  const grouped = useMemo(() => {
    const buckets = new Map<TagGroupId, Array<{ tag: string; idx: number }>>();
    for (const gid of TAG_GROUP_ORDER) {
      buckets.set(gid, []);
    }
    draftTags.forEach((tag, idx) => {
      const gid = resolveTagGroup(getTagTranslation(tag));
      buckets.get(gid)?.push({ tag, idx });
    });
    return TAG_GROUP_ORDER.map((gid) => ({
      id: gid,
      items: buckets.get(gid) ?? [],
    })).filter((bucket) => bucket.items.length > 0);
  }, [draftTags, getTagTranslation]);

  const renderTagChip = (tag: string, originalIdx: number) => {
    const tr = getTagTranslation(tag);
    const isNsfw = Boolean(tr?.isNsfw);
    return (
      <span
        key={`${tag}-${originalIdx}`}
        className={cn(
          "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5",
          isNsfw ? NSFW_TAG_PILL_CLASS : NEUTRAL_TAG_PILL_CLASS,
        )}
      >
        <span className="font-medium">{tag}</span>
        {tr?.chinese ? (
          <span className={cn("select-none", isNsfw ? "opacity-80" : "text-[var(--fg-secondary)]")}>{tr.chinese}</span>
        ) : null}
        <button
          type="button"
          disabled={disabled}
          title={t("lora.editor.removeTagTip")}
          aria-label={tag}
          onClick={() => onRemoveTag(originalIdx)}
          className="rounded p-0.5 text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
        >
          <X className="h-2.5 w-2.5" />
        </button>
        <button
          type="button"
          disabled={disabled}
          title={t("lora.editor.blacklistTagTip")}
          aria-label={`blacklist ${tag}`}
          onClick={() => onBlacklistTag(tag, originalIdx)}
          className="rounded p-0.5 text-[var(--geist-amber)] hover:bg-[var(--geist-amber-soft)] cursor-pointer"
        >
          <Ban className="h-2.5 w-2.5" />
        </button>
      </span>
    );
  };

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-[var(--fg-secondary)]">
        <span className="min-w-0">{t("lora.editor.tagsLabel")}</span>
        <div className="flex items-center gap-1.5 shrink-0">
          <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[10px]">
            {(
              [
                ["grouped", t("lora.editor.viewGrouped")],
                ["flat", t("lora.editor.viewFlat")],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setViewMode(mode)}
                className={cn(
                  "rounded px-1.5 py-0.5 font-medium transition-colors cursor-pointer",
                  viewMode === mode
                    ? "bg-[var(--bg-surface)] text-[var(--geist-blue)]"
                    : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <Badge variant="outline" className="tabular-mono">
            {t("lora.gallery.wordsCount", { count: draftTags.length })}
          </Badge>
          {onCopyCaption ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={draftTags.length === 0 && autoTags.length === 0}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[10px] font-medium text-[var(--fg-primary)] hover:border-[var(--border-strong)] disabled:opacity-45 cursor-pointer"
                  title={t("lora.editor.copyPromptTip")}
                >
                  <Copy className="h-3 w-3" />
                  <span>{t("common.copy")}</span>
                  <ChevronDown className="h-2.5 w-2.5 opacity-70" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={draftTags.length === 0}
                  onSelect={() => onCopyCaption("all")}
                >
                  <span className="flex-1">{t("lora.editor.copyAll")}</span>
                  <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">{draftTags.length}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={autoTags.length === 0}
                  onSelect={() => onCopyCaption("original")}
                >
                  <span className="flex-1">{t("lora.editor.copyOriginal")}</span>
                  <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">{autoTags.length}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      <div className="max-h-60 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
        {draftTags.length === 0 ? (
          <div className="py-3 text-center text-[11px] text-[var(--fg-muted)]">{t("lora.editor.noTags")}</div>
        ) : viewMode === "grouped" ? (
          <div className="space-y-2.5">
            {grouped.map((bucket) => {
              const isNsfwGroup = bucket.id === "nsfw";
              return (
                <div key={bucket.id} className="space-y-1">
                  <div className="flex items-center gap-1.5 text-[10px]">
                    <span
                      className={cn(
                        "font-medium",
                        isNsfwGroup ? "text-[var(--tag-nsfw)]" : "text-[var(--fg-muted)]",
                      )}
                    >
                      {t(TAG_GROUP_LABEL_KEYS[bucket.id])}
                    </span>
                    <span className="tabular-mono text-[var(--fg-quaternary)]">{bucket.items.length}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {bucket.items.map(({ tag, idx }) => renderTagChip(tag, idx))}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {draftTags.map((tag, idx) => renderTagChip(tag, idx))}
          </div>
        )}
      </div>
    </div>
  );
}
