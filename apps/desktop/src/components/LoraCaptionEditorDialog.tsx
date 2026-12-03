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
  X,
} from "lucide-react";
import { api, resolveBackendUrl } from "@/api/client";
import type { LoraItem, LoraMaskRect, TagSearchHit } from "@/api/types";
import { LoraWatermarkMaskCanvas } from "@/components/LoraWatermarkMaskCanvas";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useTagTranslations } from "@/hooks/useTagTranslations";
import { useI18n } from "@/i18n";
import { splitTags } from "@/lib/tags";
import { cn } from "@/lib/utils";

const LIGHTING_QUICK_TAGS = [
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
];

interface LoraCaptionEditorDialogProps {
  open: boolean;
  item: LoraItem | null;
  itemIndex: number;
  totalCount: number;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: (delta: -1 | 1) => void;
  onSaveCaption: (sha256: string, captionOverride: string | null) => Promise<void>;
  onSaveMasks: (sha256: string, maskRects: LoraMaskRect[]) => Promise<void>;
  onToggleExclude: (relPath: string, excluded: boolean) => Promise<void>;
  onDeleteItem: (item: LoraItem) => Promise<void>;
  onAddToBlacklist: (tag: string) => Promise<void> | void;
}

function masksEqual(a: LoraMaskRect[], b: LoraMaskRect[]): boolean {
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
  onOpenChange,
  onNavigate,
  onSaveCaption,
  onSaveMasks,
  onToggleExclude,
  onDeleteItem,
  onAddToBlacklist,
}: LoraCaptionEditorDialogProps) {
  const { t } = useI18n();
  const [draftText, setDraftText] = useState("");
  const [draftMasks, setDraftMasks] = useState<LoraMaskRect[]>([]);
  const [newTagInput, setNewTagInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const savedMasks = item?.maskRects ?? [];
  const savedMasksKey = JSON.stringify(savedMasks);
  const savedCaptionList = useMemo(() => item?.tags ?? item?.tagsPreview ?? [], [item]);

  useEffect(() => {
    if (open && item) {
      setDraftText(savedCaptionList.join(", "));
      setDraftMasks(item.maskRects ?? []);
      setNewTagInput("");
    }
  }, [open, item?.sha256, item?.captionOverride, savedMasksKey]);

  const draftTags = useMemo(() => splitTags(draftText), [draftText]);
  const tagSet = useMemo(() => new Set(draftTags.map((tag) => tag.toLowerCase())), [draftTags]);
  const captionDirty = useMemo(() => {
    const base = splitTags(savedCaptionList.join(", "));
    return draftTags.length !== base.length || draftTags.some((tag, idx) => tag !== base[idx]);
  }, [draftTags, savedCaptionList]);
  const maskDirty = useMemo(() => !masksEqual(draftMasks, savedMasks), [draftMasks, savedMasks]);
  const anyDirty = captionDirty || maskDirty;

  const [searchHits, setSearchHits] = useState<TagSearchHit[]>([]);
  const translationKeys = useMemo(() => [...draftTags, ...LIGHTING_QUICK_TAGS], [draftTags]);
  const getTagTranslation = useTagTranslations(translationKeys, open);

  useEffect(() => {
    if (!open) {
      setSearchHits([]);
      return;
    }
    const tail = newTagInput.split(",").pop()?.trim() ?? "";
    if (!tail) {
      setSearchHits([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .searchTags(tail, 8)
        .then((res) => {
          if (!cancelled) {
            setSearchHits(res.items);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSearchHits([]);
          }
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, newTagInput]);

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
    setSearchHits([]);
    appendTags(items);
  };

  const handlePickSearchTag = (hit: TagSearchHit) => {
    const parts = newTagInput.split(",");
    parts.pop();
    const prefix = parts.map((p) => p.trim()).filter(Boolean);
    appendTags([...prefix, hit.tag]);
    setNewTagInput("");
    setSearchHits([]);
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
      <DialogContent className="max-w-5xl max-h-[92vh] overflow-y-auto space-y-3">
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

        <div className="grid gap-4 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2">
              <div className="min-w-0 truncate text-xs font-medium text-[var(--fg-primary)]">
                {item.relPath || item.sha256.slice(0, 12)}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <Badge variant="outline">{item.groupFolder}</Badge>
                <Badge variant={item.captionOverride !== null ? "blue" : "default"}>
                  {item.captionOverride !== null ? t("lora.editor.manualTag") : t("lora.editor.autoTag")}
                </Badge>
                {item.excluded ? <Badge variant="amber">{t("lora.editor.excludedTag")}</Badge> : null}
              </div>
            </div>

            <LoraWatermarkMaskCanvas
              imageUrl={resolveBackendUrl(item.imageUrl)}
              alt={item.relPath}
              rects={draftMasks}
              disabled={disabled}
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
                {item.relPath ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => void onToggleExclude(item.relPath, !item.excluded)}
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
                ) : null}
                <Button size="sm" variant="destructive" disabled={disabled} onClick={() => setConfirmDeleteOpen(true)}>
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("lora.editor.removeImg")}
                </Button>
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between space-y-3">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--fg-secondary)]">
                  <span>{t("lora.editor.tagsLabel")}</span>
                  <Badge variant="outline" className="tabular-mono">
                    {t("lora.gallery.wordsCount", { count: draftTags.length })}
                  </Badge>
                </div>
                <div className="max-h-44 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
                  {draftTags.length === 0 ? (
                    <div className="py-3 text-center text-[11px] text-[var(--fg-muted)]">{t("lora.editor.noTags")}</div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {draftTags.map((tag, idx) => {
                        const tr = getTagTranslation(tag);
                        return (
                          <span
                            key={`${tag}-${idx}`}
                            className={cn(
                              "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5",
                              tr?.isNsfw
                                ? "border-[var(--geist-amber)]/40 bg-[var(--geist-amber-soft)]"
                                : "border-[var(--border-hairline)] bg-[var(--bg-surface)]",
                            )}
                          >
                            <span className="font-medium text-[var(--fg-primary)]">{tag}</span>
                            {tr?.chinese ? <span className="text-[var(--fg-secondary)]">{tr.chinese}</span> : null}
                            <button
                              type="button"
                              disabled={disabled}
                              title={t("lora.editor.removeTagTip")}
                              aria-label={tag}
                              onClick={() => removeSingleTag(idx)}
                              className="rounded p-0.5 text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                            <button
                              type="button"
                              disabled={disabled}
                              title={t("lora.editor.blacklistTagTip")}
                              aria-label={`blacklist ${tag}`}
                              onClick={() => handleBlacklistTag(tag, idx)}
                              className="rounded p-0.5 text-[var(--geist-amber)] hover:bg-[var(--geist-amber-soft)] cursor-pointer"
                            >
                              <Ban className="h-2.5 w-2.5" />
                            </button>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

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
                  <div className="flex flex-wrap gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-1.5">
                    {searchHits.map((hit) => {
                      const norm = hit.tag.replaceAll("_", " ").toLowerCase();
                      const added = tagSet.has(norm);
                      return (
                        <button
                          key={hit.tag}
                          type="button"
                          disabled={disabled}
                          onClick={() => handlePickSearchTag(hit)}
                          className={cn(
                            "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5 cursor-pointer",
                            added
                              ? "border-[var(--geist-blue)]/50 bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                              : "border-[var(--border-hairline)] bg-[var(--bg-surface)] hover:border-[var(--geist-blue)]",
                          )}
                        >
                          <span className="font-medium">{hit.tag}</span>
                          {hit.chinese ? <span className="text-[var(--fg-secondary)]">{hit.chinese}</span> : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 text-[11px] text-[var(--fg-muted)]">{t("lora.editor.lightingTags")}</span>
                  {LIGHTING_QUICK_TAGS.map((tag) => {
                    const active = tagSet.has(tag.toLowerCase());
                    const tr = getTagTranslation(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        disabled={disabled}
                        onClick={() => toggleQuickTag(tag)}
                        className={cn(
                          "font-tag inline-flex items-center gap-1 rounded border px-1.5 py-0.5 cursor-pointer",
                          active
                            ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                            : "border-[var(--border-hairline)] bg-[var(--bg-app)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]",
                        )}
                      >
                        <span>{active ? `✓ ${tag}` : `+ ${tag}`}</span>
                        {tr?.chinese ? <span className="opacity-75">{tr.chinese}</span> : null}
                      </button>
                    );
                  })}
                </div>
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
                disabled={disabled || item.captionOverride === null}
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
          description={t("lora.editor.deleteDesc", { name: item.relPath || item.sha256.slice(0, 12) })}
          confirmLabel={t("lora.gallery.confirmRemove")}
          onConfirm={() => void onDeleteItem(item)}
        />
      </DialogContent>
    </Dialog>
  );
}
