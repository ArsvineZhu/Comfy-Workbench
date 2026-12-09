import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Ban,
  CheckCircle2,
  Plus,
  RotateCcw,
  Save,
  Trash2,
} from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import { loraItemLabel, type LoraProjectItemDto, type QuickTagGroup } from "@/api/lora";
import type { ImageRegion } from "@/api/vision";
import { LoraCaptionTagList } from "@/components/LoraCaptionTagList";
import { LoraQuickTagBar } from "@/components/LoraQuickTagBar";
import { resolveProjectQuickTagGroups } from "@/components/LoraQuickTagEditor";
import { WatermarkRegionEditor } from "@/components/WatermarkRegionEditor";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useKeywordSearch } from "@/hooks/useKeywordSearch";
import { useShowTagTranslations, useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { copyText } from "@/lib/platform";
import { isExplicitRating, NSFW_TAG_PILL_CLASS } from "@/lib/tagGroups";
import { formatTagCount, splitTags } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";
import type { TagCandidate } from "@/studio/integrations/keyword/keywordTypes";

interface LoraCaptionEditorDialogProps {
  open: boolean;
  item: LoraProjectItemDto | null;
  itemIndex: number;
  totalCount: number;
  busy: boolean;
  quickTagGroups: QuickTagGroup[] | null;
  onOpenChange: (open: boolean) => void;
  onNavigate: (delta: -1 | 1) => void;
  onSaveCaption: (sha256: string, captionOverride: string | null) => Promise<void>;
  onSaveMasks: (sha256: string, maskRects: ImageRegion[]) => Promise<void>;
  onSaveQuickTagGroups: (next: QuickTagGroup[] | null) => Promise<boolean>;
  onToggleExclude: (sha256: string, excluded: boolean, label?: string) => Promise<void>;
  onDeleteItem: (item: LoraProjectItemDto) => Promise<void>;
  onAddToBlacklist: (tag: string) => Promise<void> | void;
  onNotify?: (msg: string, tone?: "default" | "error") => void;
}

function masksEqual(a: ImageRegion[], b: ImageRegion[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((r, idx) => {
    const other = b[idx];
    return (
      other !== undefined &&
      Math.abs(r.x - other.x) <= 1e-6 &&
      Math.abs(r.y - other.y) <= 1e-6 &&
      Math.abs(r.w - other.w) <= 1e-6 &&
      Math.abs(r.h - other.h) <= 1e-6
    );
  });
}

export function LoraCaptionEditorDialog({
  open,
  item,
  itemIndex,
  totalCount,
  busy,
  quickTagGroups,
  onOpenChange,
  onNavigate,
  onSaveCaption,
  onSaveMasks,
  onSaveQuickTagGroups,
  onToggleExclude,
  onDeleteItem,
  onAddToBlacklist,
  onNotify,
}: LoraCaptionEditorDialogProps) {
  const { locale, t } = useI18n();
  const showZh = useShowTagTranslations();
  const [draftText, setDraftText] = useState("");
  const [draftMasks, setDraftMasks] = useState<ImageRegion[]>([]);
  const [newTagInput, setNewTagInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const itemSha = item?.sha256 ?? null;
  const savedMasks = useMemo(() => item?.maskRects ?? [], [item?.maskRects]);
  const savedMasksKey = useMemo(
    () => savedMasks.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join(";"),
    [savedMasks],
  );
  const savedCaptionList = useMemo(
    () => (item?.effectiveCaption ? splitTags(item.effectiveCaption) : []),
    [item?.effectiveCaption],
  );
  const savedCaptionKey = savedCaptionList.join(", ");
  const latestSavedMasksRef = useRef<ImageRegion[]>(savedMasks);

  useEffect(() => {
    latestSavedMasksRef.current = savedMasks;
  }, [savedMasks]);

  useEffect(() => {
    if (open && itemSha) {
      setDraftText(savedCaptionKey);
      setNewTagInput("");
    }
  }, [open, itemSha, savedCaptionKey]);

  useEffect(() => {
    if (open && itemSha) {
      setDraftMasks(latestSavedMasksRef.current);
    }
  }, [open, itemSha, savedMasksKey]);

  const draftTags = useMemo(() => splitTags(draftText), [draftText]);
  const tagSet = useMemo(() => new Set(draftTags.map((tag) => tag.toLowerCase())), [draftTags]);
  const captionDirty = useMemo(() => {
    const base = splitTags(savedCaptionList.join(", "));
    return draftTags.length !== base.length || draftTags.some((tag, idx) => tag !== base[idx]);
  }, [draftTags, savedCaptionList]);
  const maskDirty = useMemo(() => !masksEqual(draftMasks, savedMasks), [draftMasks, savedMasks]);
  const anyDirty = captionDirty || maskDirty;

  const searchTail = newTagInput.split(/[,，]/).pop()?.trim() ?? "";
  const searchHits = useKeywordSearch(searchTail, { enabled: open, limit: 16, debounceMs: 80 });
  const quickTagKeys = useMemo(
    () => resolveProjectQuickTagGroups(quickTagGroups, locale).flatMap((group) => group.tags),
    [quickTagGroups, locale],
  );
  const searchHitKeys = useMemo(() => searchHits.map((hit) => hit.canonical.replaceAll("_", " ")), [searchHits]);
  const translationKeys = useMemo(
    () => [...draftTags, ...quickTagKeys, ...searchHitKeys],
    [draftTags, quickTagKeys, searchHitKeys],
  );
  const getTagTranslation = useTagTranslations(translationKeys, open);

  const persistDirty = async () => {
    if (!item || (!captionDirty && !maskDirty)) {
      return;
    }
    setSaving(true);
    try {
      if (captionDirty) {
        await onSaveCaption(item.sha256, draftTags.join(", "));
      }
      if (maskDirty) {
        await onSaveMasks(item.sha256, draftMasks);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSaveCurrent = async () => {
    await persistDirty();
  };

  const handleStep = async (delta: -1 | 1) => {
    const nextIdx = itemIndex + delta;
    if (nextIdx < 0 || nextIdx >= totalCount) {
      return;
    }
    await persistDirty();
    onNavigate(delta);
  };

  const handleSaveAndNext = async () => {
    await persistDirty();
    if (itemIndex + 1 < totalCount) {
      onNavigate(1);
    } else {
      onOpenChange(false);
    }
  };

  const keyActionsRef = useRef({
    save: handleSaveCurrent,
    step: handleStep,
    disabled: false,
    hasPrev: false,
    hasNext: false,
  });
  const disabled = busy || saving;
  keyActionsRef.current = {
    save: handleSaveCurrent,
    step: handleStep,
    disabled,
    hasPrev: itemIndex > 0,
    hasNext: itemIndex + 1 < totalCount,
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      const cur = keyActionsRef.current;
      if (cur.disabled) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void cur.save();
      } else if (e.altKey && e.key === "ArrowLeft" && cur.hasPrev) {
        e.preventDefault();
        void cur.step(-1);
      } else if (e.altKey && e.key === "ArrowRight" && cur.hasNext) {
        e.preventDefault();
        void cur.step(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!item) {
    return null;
  }
  const itemDisplayLabel = loraItemLabel(item);
  const itemImageUrl = item.mediaUrl ?? item.thumbUrl ?? "";

  const removeSingleTag = (indexToRemove: number) => {
    setDraftText(draftTags.filter((_, idx) => idx !== indexToRemove).join(", "));
  };

  const handleBlacklistTag = (tag: string, indexToRemove: number) => {
    removeSingleTag(indexToRemove);
    void onAddToBlacklist(tag);
  };

  const appendTags = (tagsToAdd: string[]) => {
    const next = [...draftTags];
    const seen = new Set(draftTags.map((tag) => tag.toLowerCase()));
    for (const raw of tagsToAdd) {
      const cleaned = raw.trim().replaceAll("_", " ");
      if (cleaned && !seen.has(cleaned.toLowerCase())) {
        seen.add(cleaned.toLowerCase());
        next.push(cleaned);
      }
    }
    setDraftText(next.join(", "));
  };

  const handleAddInput = () => {
    const items = splitTags(newTagInput);
    if (items.length === 0) {
      return;
    }
    setNewTagInput("");
    appendTags(items);
  };

  const handlePickSearchTag = (hit: TagCandidate) => {
    const parts = newTagInput.split(/[,，]/);
    parts.pop();
    const prefix = parts.map((p) => p.trim()).filter(Boolean);
    appendTags([...prefix, hit.canonical.replaceAll("_", " ")]);
    setNewTagInput("");
  };

  const toggleQuickTag = (tag: string) => {
    if (tagSet.has(tag.toLowerCase())) {
      setDraftText(draftTags.filter((itemTag) => itemTag.toLowerCase() !== tag.toLowerCase()).join(", "));
    } else {
      appendTags([tag]);
    }
  };

  const handleRevert = async () => {
    setSaving(true);
    try {
      await onSaveCaption(item.sha256, null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl max-h-[92vh] overflow-y-auto space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{t("lora.editor.title")}</DialogTitle>
            {itemIndex >= 0 && totalCount > 0 ? (
              <Badge variant="outline" className="tabular-mono">
                {t("lora.editor.indexBadge", { index: itemIndex + 1, total: totalCount })}
              </Badge>
            ) : null}
            {anyDirty ? <Badge variant="amber">{t("lora.editor.dirtyBadge")}</Badge> : null}
          </div>
          <div className="text-[11px] text-[var(--fg-muted)]">{t("lora.editor.shortcut")}</div>
        </div>

        <div className="grid gap-4 md:grid-cols-[minmax(0,0.95fr)_minmax(0,1.25fr)]">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2">
              <div className="min-w-0 truncate text-xs font-medium text-[var(--fg-primary)]">
                {itemDisplayLabel}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {item.groupFolder && item.groupFolder !== "_root" ? (
                  <Badge variant="outline">{item.groupFolder}</Badge>
                ) : null}
                <Badge variant={item.captionOverride !== undefined ? "blue" : "default"}>
                  {item.captionOverride !== undefined ? t("lora.editor.manualTag") : t("lora.editor.autoTag")}
                </Badge>
                {item.excluded ? <Badge variant="amber">{t("lora.editor.excludedTag")}</Badge> : null}
              </div>
            </div>

            <WatermarkRegionEditor
              key={item.sha256}
              sha256={item.sha256}
              imageUrl={resolveBackendUrl(itemImageUrl)}
              alt={itemDisplayLabel}
              rects={draftMasks}
              disabled={disabled}
              explicitHint={isExplicitRating(item.rating)}
              onChange={setDraftMasks}
            />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="outline" disabled={disabled || itemIndex <= 0} onClick={() => void handleStep(-1)}>
                  <ArrowLeft className="h-3.5 w-3.5" />
                  {t("lora.editor.prev")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || itemIndex + 1 >= totalCount}
                  onClick={() => void handleStep(1)}
                >
                  {t("lora.editor.next")}
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void onToggleExclude(item.sha256, !item.excluded, itemDisplayLabel)}
                >
                  {item.excluded ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-[var(--geist-green)]" />
                      {t("lora.gallery.restore")}
                    </>
                  ) : (
                    <>
                      <Ban className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
                      {t("lora.gallery.exclude")}
                    </>
                  )}
                </Button>
                <Button size="sm" variant="destructive" disabled={disabled} onClick={() => setConfirmDeleteOpen(true)}>
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("lora.editor.removeImg")}
                </Button>
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between space-y-3">
            <div className="space-y-3">
              <LoraCaptionTagList
                draftTags={draftTags}
                autoTags={item.autoTags ?? []}
                disabled={disabled}
                getTagTranslation={getTagTranslation}
                onRemoveTag={removeSingleTag}
                onBlacklistTag={handleBlacklistTag}
                onCopyCaption={(mode) => {
                  const list = mode === "original" ? (item.autoTags ?? []) : draftTags;
                  const cleanText = list.map((s) => s.trim()).filter(Boolean).join(", ");
                  if (!cleanText) {
                    return;
                  }
                  void copyText(cleanText);
                  onNotify?.(
                    mode === "original"
                      ? t("lora.editor.copiedOriginal", { count: list.length })
                      : t("lora.editor.copiedAll", { count: list.length }),
                  );
                }}
              />

              <div className="space-y-1.5">
                <div className="flex gap-1.5">
                  <Input
                    value={newTagInput}
                    disabled={disabled}
                    onChange={(e) => setNewTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddInput();
                      }
                    }}
                    placeholder={t("lora.editor.addPlaceholder")}
                    className="h-8 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={disabled || !newTagInput.trim()}
                    onClick={handleAddInput}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("common.add")}
                  </Button>
                </div>

                {searchHits.length > 0 ? (
                  <div className="flex max-h-36 flex-wrap gap-1 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-1.5">
                    {searchHits.map((hit) => {
                      const formatted = hit.canonical.replaceAll("_", " ");
                      const added = tagSet.has(formatted.toLowerCase());
                      const hitTr = getTagTranslation(formatted);
                      return (
                        <button
                          key={hit.canonical}
                          type="button"
                          disabled={disabled}
                          onClick={() => handlePickSearchTag(hit)}
                          className={cn(
                            "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5 cursor-pointer",
                            added
                              ? "border-[var(--geist-blue)]/50 bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                              : hitTr?.isNsfw
                                ? `${NSFW_TAG_PILL_CLASS} hover:brightness-110`
                                : "border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-[var(--geist-blue)]",
                          )}
                        >
                          <span className="font-medium">{formatted}</span>
                          {showZh && hit.translation ? (
                            <span className={hitTr?.isNsfw && !added ? "opacity-80" : "text-[var(--fg-secondary)]"}>
                              {hit.translation}
                            </span>
                          ) : null}
                          {hit.aliasFrom ? (
                            <span className="text-[10px] text-[var(--fg-muted)]">≈ {hit.aliasFrom.replaceAll("_", " ")}</span>
                          ) : null}
                          {hit.count > 0 ? (
                            <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                              {formatTagCount(hit.count)}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <LoraQuickTagBar
                  groups={quickTagGroups}
                  tagSet={tagSet}
                  disabled={disabled}
                  getTagTranslation={getTagTranslation}
                  onToggleTag={toggleQuickTag}
                  onSaveGroups={onSaveQuickTagGroups}
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-[var(--fg-secondary)]" htmlFor="lora-caption-textarea">
                  {t("lora.editor.fullCaptionLabel")}
                </label>
                <textarea
                  id="lora-caption-textarea"
                  rows={5}
                  disabled={disabled}
                  value={draftText}
                  onChange={(e) => setDraftText(e.target.value)}
                  className="font-tag w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2 leading-relaxed text-[var(--fg-primary)] focus:border-[var(--geist-blue)] focus:outline-none"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[var(--border-hairline)]">
              <Button
                size="sm"
                variant="outline"
                disabled={disabled || item.captionOverride === undefined}
                onClick={() => void handleRevert()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("lora.editor.revertAuto")}
              </Button>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
                  {t("common.close")}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={disabled || !anyDirty}
                  onClick={() => void handleSaveCurrent()}
                >
                  <Save className="h-3.5 w-3.5" />
                  {t("lora.editor.saveCurrent")}
                </Button>
                <Button size="sm" variant="primary" disabled={disabled} onClick={() => void handleSaveAndNext()}>
                  <Save className="h-3.5 w-3.5" />
                  {itemIndex + 1 < totalCount ? t("lora.editor.saveNext") : t("lora.editor.saveClose")}
                </Button>
              </div>
            </div>
          </div>
        </div>

        <ConfirmDialog
          open={confirmDeleteOpen}
          onOpenChange={setConfirmDeleteOpen}
          title={t("lora.editor.deleteTitle")}
          description={t("lora.editor.deleteDesc", { name: itemDisplayLabel })}
          confirmLabel={t("lora.gallery.confirmRemove")}
          onConfirm={() => void onDeleteItem(item)}
        />
      </DialogContent>
    </Dialog>
  );
}
