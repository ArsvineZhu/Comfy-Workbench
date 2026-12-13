import { useMemo, useState } from "react";
import { Pencil, Plus, RotateCcw, Save, Tags, Trash2, X } from "lucide-react";
import type { QuickTagGroup as LoraQuickTagGroup } from "@comfy-workbench/protocol";
import type { Locale } from "@/api/system";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ExpandableField } from "@/components/ui/expandable-field";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { NSFW_TAG_PILL_CLASS } from "@/lib/tagGroups";
import { mergeUniqueTags, splitTags } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";
import "@/styles/components/LoraTagSettings.css";

const DEFAULT_QUICK_TAG_GROUPS_ZH: readonly LoraQuickTagGroup[] = [
  {
    name: "视角机位",
    tags: [
      "from below",
      "from above",
      "from behind",
      "from side",
      "dutch angle",
      "pov",
      "fisheye",
      "foreshortening",
      "eye level",
      "perspective",
    ],
  },
  {
    name: "构图景别",
    tags: [
      "full body",
      "cowboy shot",
      "upper body",
      "portrait",
      "close-up",
      "wide shot",
      "very wide shot",
      "cropped legs",
      "out of frame",
      "centered",
    ],
  },
  {
    name: "姿势视线",
    tags: [
      "standing",
      "sitting",
      "kneeling",
      "lying",
      "on back",
      "on stomach",
      "leaning forward",
      "looking at viewer",
      "looking back",
      "looking away",
      "arms up",
      "crossed arms",
      "walking",
      "running",
      "floating",
      "bent over",
    ],
  },
  {
    name: "光影氛围",
    tags: [
      "sunlight",
      "backlighting",
      "dappled sunlight",
      "sunbeam",
      "sunset",
      "night",
      "dim lighting",
      "shadow",
      "warm lighting",
      "cool lighting",
      "rim lighting",
      "chiaroscuro",
    ],
  },
];

const DEFAULT_QUICK_TAG_GROUPS_EN: readonly LoraQuickTagGroup[] = [
  { name: "Camera", tags: DEFAULT_QUICK_TAG_GROUPS_ZH[0]!.tags.slice() },
  { name: "Framing", tags: DEFAULT_QUICK_TAG_GROUPS_ZH[1]!.tags.slice() },
  { name: "Pose & Gaze", tags: DEFAULT_QUICK_TAG_GROUPS_ZH[2]!.tags.slice() },
  { name: "Lighting", tags: DEFAULT_QUICK_TAG_GROUPS_ZH[3]!.tags.slice() },
];

function getDefaultQuickTagGroups(locale: Locale): LoraQuickTagGroup[] {
  const src = locale === "zh-CN" ? DEFAULT_QUICK_TAG_GROUPS_ZH : DEFAULT_QUICK_TAG_GROUPS_EN;
  return src.map((group) => ({ name: group.name, tags: [...group.tags] }));
}

export function resolveProjectQuickTagGroups(
  configured: readonly LoraQuickTagGroup[] | null | undefined,
  locale: Locale,
): LoraQuickTagGroup[] {
  if (configured === null || configured === undefined) {
    return getDefaultQuickTagGroups(locale);
  }
  return configured.map((group) => ({ name: group.name, tags: [...group.tags] }));
}

interface LoraQuickTagEditorProps {
  groups: LoraQuickTagGroup[] | null | undefined;
  busy: boolean;
  embedded?: boolean;
  onSave: (next: LoraQuickTagGroup[] | null) => Promise<boolean>;
  onDone?: () => void;
}

export function LoraQuickTagEditor({
  groups,
  busy,
  embedded = false,
  onSave,
  onDone,
}: LoraQuickTagEditorProps) {
  const { locale, t } = useI18n();
  const baseGroups = useMemo(() => resolveProjectQuickTagGroups(groups, locale), [groups, locale]);
  const [draft, setDraft] = useState<LoraQuickTagGroup[] | null | undefined>(() => embedded ? groups ?? null : undefined);
  const [activeIdx, setActiveIdx] = useState(0);
  const [newGroupName, setNewGroupName] = useState("");
  const [newTagsInput, setNewTagsInput] = useState("");
  const [saving, setSaving] = useState(false);

  const editing = draft !== undefined;
  const visibleGroups = useMemo(
    () => draft === undefined ? baseGroups : draft ?? getDefaultQuickTagGroups(locale),
    [baseGroups, draft, locale],
  );

  const safeIdx = Math.min(activeIdx, Math.max(0, visibleGroups.length - 1));
  const activeGroup = visibleGroups[safeIdx] ?? null;
  const getTagTranslation = useTagTranslations(activeGroup?.tags ?? [], activeGroup !== null);

  const hasInvalidGroup = useMemo(() => {
    const seen = new Set<string>();
    for (const group of visibleGroups) {
      const cleaned = group.name.trim().toLowerCase();
      if (!cleaned || seen.has(cleaned)) {
        return true;
      }
      seen.add(cleaned);
    }
    return false;
  }, [visibleGroups]);

  const dirty = useMemo(() => {
    if (draft === undefined) return false;
    if (draft === null) return groups != null;
    if (draft.length !== baseGroups.length) {
      return true;
    }
    return draft.some((g, idx) => {
      const base = baseGroups[idx];
      return (
        !base ||
        g.name.trim() !== base.name ||
        g.tags.length !== base.tags.length ||
        g.tags.some((tag, tIdx) => tag !== base.tags[tIdx])
      );
    });
  }, [draft, baseGroups, groups]);

  const disabled = busy || saving;

  const handleAddGroup = () => {
    const cleaned = newGroupName.trim();
    if (!cleaned) {
      return;
    }
    const duplicate = visibleGroups.some((g) => g.name.trim().toLowerCase() === cleaned.toLowerCase());
    if (duplicate) {
      return;
    }
    const next = [...visibleGroups, { name: cleaned, tags: [] }];
    setDraft(next);
    setActiveIdx(next.length - 1);
    setNewGroupName("");
  };

  const handleRenameActive = (name: string) => {
    setDraft(visibleGroups.map((g, idx) => (idx === safeIdx ? { ...g, name } : g)));
  };

  const handleRemoveGroup = (idxToRemove: number) => {
    setDraft(visibleGroups.filter((_, idx) => idx !== idxToRemove));
    setActiveIdx((prev) => Math.max(0, prev > idxToRemove ? prev - 1 : prev === idxToRemove ? 0 : prev));
  };

  const handleAddTags = () => {
    if (!activeGroup) {
      return;
    }
    const parsed = splitTags(newTagsInput, true);
    if (parsed.length === 0) {
      return;
    }
    setDraft(visibleGroups.map((g, idx) => (idx === safeIdx ? { ...g, tags: mergeUniqueTags(g.tags, parsed) } : g)));
    setNewTagsInput("");
  };

  const handleRemoveTag = (tagToRemove: string) => {
    setDraft(visibleGroups.map((g, idx) =>
      idx === safeIdx ? { ...g, tags: g.tags.filter((item) => item !== tagToRemove) } : g,
    ));
  };

  const finishEditing = () => {
    setDraft(undefined);
    setNewGroupName("");
    setNewTagsInput("");
    onDone?.();
  };

  const commit = async () => {
    if (!editing || disabled || hasInvalidGroup) return;
    const pendingTags = splitTags(newTagsInput, true);
    const finalized = draft === null && !pendingTags.length ? null : visibleGroups.map((g, idx) => ({
      name: g.name.trim(),
      tags: idx === safeIdx && pendingTags.length > 0 ? mergeUniqueTags(g.tags, pendingTags) : g.tags,
    }));
    setSaving(true);
    try {
      if (await onSave(finalized)) finishEditing();
    } finally {
      setSaving(false);
    }
  };

  const resetDraft = (next: LoraQuickTagGroup[] | null) => {
    setDraft(next);
    setActiveIdx(0);
    setNewGroupName("");
    setNewTagsInput("");
  };

  const body = (
    <div className="space-y-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        {visibleGroups.map((group, idx) => (
          <button
            key={`${group.name}-${idx}`}
            type="button"
            disabled={editing && disabled}
            aria-pressed={idx === safeIdx}
            onClick={() => setActiveIdx(idx)}
            className={cn(
              "inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium cursor-pointer",
              idx === safeIdx
                ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
            )}
          >
            <span>{group.name.trim() || t("lora.quickTags.untitled")}</span>
            <Badge variant="outline" className="px-1 py-0 text-[10px]">
              {group.tags.length}
            </Badge>
          </button>
        ))}

        {editing ? <ExpandableField label={t("lora.quickTags.addGroup")} disabled={disabled} className="max-w-[18rem]">
          <div className="flex items-center gap-1">
            <Input
              value={newGroupName}
              disabled={disabled}
              onChange={(e) => setNewGroupName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAddGroup();
                }
              }}
              placeholder={t("lora.quickTags.newGroupPlaceholder")}
              className="h-7 w-32 text-[11px]"
            />
            <Button size="sm" variant="secondary" disabled={disabled || !newGroupName.trim()} onClick={handleAddGroup}>
              <Plus className="h-3 w-3" />
              {t("lora.quickTags.addGroup")}
            </Button>
          </div>
        </ExpandableField> : null}
      </div>

      {activeGroup ? (
        <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
          {editing ? <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-[var(--fg-secondary)]">{t("lora.quickTags.groupName")}</span>
              <Input
                aria-label={t("lora.quickTags.groupName")}
                value={activeGroup.name}
                disabled={disabled}
                onChange={(e) => handleRenameActive(e.target.value)}
                className="h-7 w-40 text-[11px]"
              />
            </div>
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => handleRemoveGroup(safeIdx)}
              className="text-[var(--geist-red)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t("lora.quickTags.deleteGroup")}
            </Button>
          </div> : null}

          <div className="flex flex-wrap gap-1">
            {activeGroup.tags.length === 0 ? (
              <span className="text-[11px] text-[var(--fg-muted)]">{t("lora.quickTags.emptyGroupTags")}</span>
            ) : (
              activeGroup.tags.map((tag) => {
                const tr = getTagTranslation(tag);
                return (
                  <span
                    key={tag}
                    className={cn(
                      "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5",
                      tr?.isNsfw
                        ? NSFW_TAG_PILL_CLASS
                        : "border-[var(--border-hairline)] bg-[var(--bg-app)] text-[var(--fg-primary)]",
                    )}
                  >
                    <span className="font-medium">{tag}</span>
                    {tr?.chinese ? (
                      <span className={tr?.isNsfw ? "opacity-80" : "text-[var(--fg-secondary)]"}>{tr.chinese}</span>
                    ) : null}
                    {editing ? <button
                      type="button"
                      disabled={disabled}
                      aria-label={tag}
                      onClick={() => handleRemoveTag(tag)}
                      className="text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button> : null}
                  </span>
                );
              })
            )}
          </div>

          {editing ? <ExpandableField label={t("lora.quickTags.addTagsPlaceholder")} disabled={disabled} className="max-w-md">
            <div className="flex max-w-md gap-1.5">
              <Input
                value={newTagsInput}
                disabled={disabled}
                onChange={(e) => setNewTagsInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddTags();
                  }
                }}
                placeholder={t("lora.quickTags.addTagsPlaceholder")}
                className="h-7 text-[11px]"
              />
              <Button size="sm" variant="secondary" disabled={disabled || !newTagsInput.trim()} onClick={handleAddTags}>
                <Plus className="h-3 w-3" />
                {t("common.add")}
              </Button>
            </div>
          </ExpandableField> : null}
        </div>
      ) : (
        <div className="rounded-md border border-dashed border-[var(--border-hairline)] py-4 text-center text-[11px] text-[var(--fg-muted)]">
          {t("lora.quickTags.emptyGroups")}
        </div>
      )}

      {editing ? <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || draft === null}
            onClick={() => resetDraft(null)}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t("lora.quickTags.resetDefault")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || visibleGroups.length === 0}
            onClick={() => resetDraft([])}
          >
            {t("lora.quickTags.clearAll")}
          </Button>
          {hasInvalidGroup ? (
            <span className="text-[11px] text-[var(--geist-red)]">{t("lora.quickTags.invalidGroup")}</span>
          ) : null}
        </div>

        <div className="lora-tag-settings__actions">
          <Button size="sm" variant="ghost" disabled={saving} onClick={finishEditing}>{t("common.cancel")}</Button>
          <Button size="sm" variant="primary" disabled={disabled || hasInvalidGroup || (!dirty && !newTagsInput.trim())}
            onClick={() => void commit()}>
            <Save aria-hidden="true" />
            {t("lora.quickTags.save")}
          </Button>
        </div>
      </div> : null}
    </div>
  );
  if (embedded) return body;

  const editLabel = t("lora.quickTags.editGroups");
  return (
    <Card aria-busy={saving}>
      <CardHeader className="lora-tag-settings__header">
        <div className="lora-tag-settings__heading">
          <Tags aria-hidden="true" />
          <CardTitle>{t("lora.quickTags.title")}</CardTitle>
        </div>
        <div className="lora-tag-settings__header-actions">
          <span className="lora-tag-settings__hint tabular-mono">
            {t("lora.quickTags.summaryBadge", {
              groups: visibleGroups.length,
              tags: visibleGroups.reduce((total, group) => total + group.tags.length, 0),
            })}
          </span>
          {!editing ? <Button size="icon-sm" variant="ghost" disabled={disabled}
            aria-label={editLabel} title={editLabel} onClick={() => setDraft(groups ?? null)}>
            <Pencil aria-hidden="true" />
          </Button> : null}
        </div>
      </CardHeader>
      <CardContent className="lora-tag-settings__content">{body}</CardContent>
    </Card>
  );
}
