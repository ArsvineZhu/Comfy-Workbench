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
import { resolveBackendUrl } from "@/api/client";
import type { LoraItem, LoraMaskRect } from "@/api/types";
import { LoraWatermarkMaskCanvas } from "@/components/LoraWatermarkMaskCanvas";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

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

function parseCaptionTags(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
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

  const draftTags = useMemo(() => parseCaptionTags(draftText), [draftText]);
  const tagSet = useMemo(() => new Set(draftTags.map((t) => t.toLowerCase())), [draftTags]);
  const captionDirty = useMemo(() => {
    const base = parseCaptionTags(savedCaptionList.join(", "));
    return draftTags.length !== base.length || draftTags.some((t, idx) => t !== base[idx]);
  }, [draftTags, savedCaptionList]);
  const maskDirty = useMemo(() => !masksEqual(draftMasks, savedMasks), [draftMasks, savedMasks]);
  const anyDirty = captionDirty || maskDirty;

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
    const seen = new Set(draftTags.map((t) => t.toLowerCase()));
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
    const items = newTagInput
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (items.length === 0) {
      return;
    }
    setNewTagInput("");
    appendTags(items);
  };

  const toggleQuickTag = (tag: string) => {
    if (tagSet.has(tag.toLowerCase())) {
      setDraftText(draftTags.filter((t) => t.toLowerCase() !== tag.toLowerCase()).join(", "));
    } else {
      appendTags([tag]);
    }
  };

  const handleRevert = async () => {
    setSaving(true);
    try {
      await onSaveCaption(item.sha256, null);
      if (maskDirty) {
        await onSaveMasks(item.sha256, draftMasks);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[92vh] overflow-y-auto space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>精细打标与角标水印遮罩</DialogTitle>
            {itemIndex >= 0 && totalCount > 0 ? (
              <Badge variant="outline" className="tabular-mono">
                第 {itemIndex + 1} / {totalCount} 张
              </Badge>
            ) : null}
            {anyDirty ? <Badge variant="amber">未保存修改</Badge> : null}
          </div>
          <div className="text-[11px] text-[var(--fg-muted)]">
            Ctrl+S 保存当前 / Alt+←→ 切换并自动保存
          </div>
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
                  {item.captionOverride !== null ? "手动覆盖" : "自动清洗"}
                </Badge>
                {item.excluded ? <Badge variant="amber">已排除</Badge> : null}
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
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || itemIndex <= 0}
                  onClick={() => void handleStep(-1)}
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  上一张
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled || itemIndex + 1 >= totalCount}
                  onClick={() => void handleStep(1)}
                >
                  下一张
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
                        恢复使用
                      </>
                    ) : (
                      <>
                        <Ban className="h-3.5 w-3.5 text-[var(--geist-amber)]" />
                        排除此图
                      </>
                    )}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={disabled}
                  onClick={() => setConfirmDeleteOpen(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  移除图片
                </Button>
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between space-y-3">
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-[var(--fg-secondary)]">
                  <span>当前训练标签（点 × 从本图移除，屏蔽按钮加入全项目黑名单）</span>
                  <Badge variant="outline" className="tabular-mono">
                    {draftTags.length} 词
                  </Badge>
                </div>
                <div className="max-h-44 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
                  {draftTags.length === 0 ? (
                    <div className="py-3 text-center text-[11px] text-[var(--fg-muted)]">暂无标签</div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {draftTags.map((tag, idx) => (
                        <span
                          key={`${tag}-${idx}`}
                          className="inline-flex items-center gap-1 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px]"
                        >
                          <span className="text-[var(--fg-primary)]">{tag}</span>
                          <button
                            type="button"
                            disabled={disabled}
                            title="仅从此图移除"
                            aria-label={`从此图移除 ${tag}`}
                            onClick={() => removeSingleTag(idx)}
                            className="rounded p-0.5 text-[var(--fg-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)] cursor-pointer"
                          >
                            <X className="h-2.5 w-2.5" />
                          </button>
                          <button
                            type="button"
                            disabled={disabled}
                            title="加入项目黑名单并全项目移除"
                            aria-label={`将 ${tag} 加入黑名单`}
                            onClick={() => handleBlacklistTag(tag, idx)}
                            className="rounded p-0.5 text-[var(--geist-amber)] hover:bg-[var(--geist-amber-soft)] cursor-pointer"
                          >
                            <Ban className="h-2.5 w-2.5" />
                          </button>
                        </span>
                      ))}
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
                    placeholder="输入新标签，逗号分隔"
                    className="h-8 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={disabled || !newTagInput.trim()}
                    onClick={handleAddInput}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <span className="mr-1 text-[11px] text-[var(--fg-muted)]">光影补词</span>
                  {LIGHTING_QUICK_TAGS.map((tag) => {
                    const active = tagSet.has(tag.toLowerCase());
                    return (
                      <button
                        key={tag}
                        type="button"
                        disabled={disabled}
                        onClick={() => toggleQuickTag(tag)}
                        className={
                          active
                            ? "rounded border border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] px-1.5 py-0.5 text-[10px] text-[var(--geist-blue)] cursor-pointer"
                            : "rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[10px] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)] cursor-pointer"
                        }
                      >
                        {active ? `✓ ${tag}` : `+ ${tag}`}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-[var(--fg-secondary)]" htmlFor="lora-caption-textarea">
                  完整 Caption 文本（逗号分隔，支持直接增删或调整词序）
                </label>
                <textarea
                  id="lora-caption-textarea"
                  rows={5}
                  disabled={disabled}
                  value={draftText}
                  onChange={(e) => setDraftText(e.target.value)}
                  className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2 text-xs text-[var(--fg-primary)] focus:border-[var(--geist-blue)] focus:outline-none"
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
                恢复自动清洗
              </Button>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
                  关闭
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={disabled || !anyDirty}
                  onClick={() => void handleSaveCurrent()}
                >
                  <Save className="h-3.5 w-3.5" />
                  保存当前
                </Button>
                <Button size="sm" variant="primary" disabled={disabled} onClick={() => void handleSaveAndNext()}>
                  <Save className="h-3.5 w-3.5" />
                  {itemIndex + 1 < totalCount ? "保存并下一张" : "保存并关闭"}
                </Button>
              </div>
            </div>
          </div>
        </div>

        <ConfirmDialog
          open={confirmDeleteOpen}
          onOpenChange={setConfirmDeleteOpen}
          title="确认移除原始样本图片？"
          description={`将从磁盘 01_raw 目录删除「${item.relPath || item.sha256.slice(0, 12)}」并同步清理排除与水印蒙版记录。该操作不可撤销。`}
          confirmLabel="确认移除"
          onConfirm={() => void onDeleteItem(item)}
        />
      </DialogContent>
    </Dialog>
  );
}
