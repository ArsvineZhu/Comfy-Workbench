import { useEffect, useMemo, useState } from "react";
import { RotateCcw, Settings2 } from "lucide-react";
import type { LoraQuickTagGroup } from "@/api/lora";
import type { TagTranslationEntry } from "@/api/vision";
import { LoraQuickTagEditor, resolveProjectQuickTagGroups } from "@/components/LoraQuickTagEditor";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { NSFW_TAG_PILL_CLASS } from "@/lib/tagGroups";
import { cn } from "@/lib/utils";

interface LoraQuickTagBarProps {
  groups: LoraQuickTagGroup[] | null;
  tagSet: ReadonlySet<string>;
  disabled: boolean;
  getTagTranslation: (tag: string) => TagTranslationEntry | undefined;
  onToggleTag: (tag: string) => void;
  onSaveGroups: (next: LoraQuickTagGroup[] | null) => Promise<void> | void;
}

export function LoraQuickTagBar({
  groups,
  tagSet,
  disabled,
  getTagTranslation,
  onToggleTag,
  onSaveGroups,
}: LoraQuickTagBarProps) {
  const { locale, t } = useI18n();
  const resolved = useMemo(() => resolveProjectQuickTagGroups(groups, locale), [groups, locale]);
  const [activeName, setActiveName] = useState(resolved[0]?.name ?? "");
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!resolved.some((group) => group.name === activeName)) {
      setActiveName(resolved[0]?.name ?? "");
    }
  }, [resolved, activeName]);

  const current = resolved.find((group) => group.name === activeName) ?? resolved[0];

  return (
    <div className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        {editing ? (
          <span className="text-[11px] font-medium text-[var(--fg-secondary)]">
            {t("lora.quickTags.title")}
          </span>
        ) : (
          <div className="flex flex-wrap items-center gap-1">
            {resolved.map((category) => (
              <button
                key={category.name}
                type="button"
                disabled={disabled}
                onClick={() => setActiveName(category.name)}
                className={cn(
                  "rounded border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                  current?.name === category.name
                    ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                )}
              >
                {category.name}
              </button>
            ))}
          </div>
        )}

        <Button
          size="sm"
          variant={editing ? "secondary" : "ghost"}
          disabled={disabled}
          onClick={() => setEditing((prev) => !prev)}
          className="h-6 px-2 text-[11px]"
        >
          <Settings2 className="h-3 w-3" />
          {editing ? t("lora.quickTags.closeEdit") : t("lora.quickTags.customize")}
        </Button>
      </div>

      {editing ? (
        <LoraQuickTagEditor
          groups={groups}
          busy={disabled}
          compact
          onSave={onSaveGroups}
          onDone={() => setEditing(false)}
        />
      ) : resolved.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-[11px] text-[var(--fg-muted)]">
          <span>{t("lora.quickTags.emptyGroups")}</span>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => setEditing(true)}>
              {t("lora.quickTags.customize")}
            </Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => void onSaveGroups(null)}>
              <RotateCcw className="h-3 w-3" />
              {t("lora.quickTags.resetDefault")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1">
          {current?.tags.length === 0 ? (
            <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.quickTags.emptyGroupTags")}</span>
          ) : (
            current?.tags.map((tag) => {
              const active = tagSet.has(tag.toLowerCase());
              const tr = getTagTranslation(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  disabled={disabled}
                  onClick={() => onToggleTag(tag)}
                  className={cn(
                    "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5 cursor-pointer",
                    active
                      ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                      : tr?.isNsfw
                        ? `${NSFW_TAG_PILL_CLASS} hover:brightness-110`
                        : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  <span>{active ? `✓ ${tag}` : `+ ${tag}`}</span>
                  {tr?.chinese ? <span className="opacity-75">{tr.chinese}</span> : null}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
