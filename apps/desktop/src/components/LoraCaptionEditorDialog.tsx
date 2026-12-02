import { useEffect, useMemo, useState } from "react";
import { Ban, Plus, RotateCcw, Save, X } from "lucide-react";
import { resolveBackendUrl } from "@/api/client";
import type { LoraItem } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onSaveCaption: (sha256: string, captionOverride: string | null) => Promise<void>;
  onAddToBlacklist: (tag: string) => Promise<void> | void;
}

function parseCaptionTags(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function LoraCaptionEditorDialog({
  open,
  item,
  busy,
  onOpenChange,
  onSaveCaption,
  onAddToBlacklist,
}: LoraCaptionEditorDialogProps) {
  const [draftText, setDraftText] = useState("");
  const [newTagInput, setNewTagInput] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && item) {
      const initial = item.tags ?? item.tagsPreview;
      setDraftText(initial.join(", "));
      setNewTagInput("");
    }
  }, [open, item?.sha256, item?.captionOverride]);

  const draftTags = useMemo(() => parseCaptionTags(draftText), [draftText]);
  const tagSet = useMemo(() => new Set(draftTags.map((t) => t.toLowerCase())), [draftTags]);

  if (!item) {
    return null;
  }

  const removeSingleTag = (indexToRemove: number) => {
    const next = draftTags.filter((_, idx) => idx !== indexToRemove);
    setDraftText(next.join(", "));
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
    const items = newTagInput.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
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

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSaveCaption(item.sha256, draftTags.join(", "));
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  const handleRevert = async () => {
    setSaving(true);
    try {
      await onSaveCaption(item.sha256, null);
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };

  const disabled = busy || saving;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto space-y-3">
        <DialogTitle>单图标签查看与编辑</DialogTitle>

        <div className="flex flex-wrap items-center gap-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
          <img
            src={resolveBackendUrl(item.imageUrl)}
            alt={item.relPath}
            className="h-20 w-20 rounded object-cover border border-[var(--border-hairline)] shrink-0"
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="truncate text-xs font-medium text-[var(--fg-primary)]">
              {item.relPath || item.sha256.slice(0, 12)}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">{item.groupFolder}</Badge>
              <Badge variant="outline" className="tabular-mono">
                {draftTags.length} 词
              </Badge>
              <Badge variant={item.captionOverride !== null ? "blue" : "default"}>
                {item.captionOverride !== null ? "手动覆盖" : "自动清洗"}
              </Badge>
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-[var(--fg-secondary)]">
            当前训练标签（点 × 仅从本图移除，点屏蔽按钮加入项目黑名单并全项目移除）
          </div>
          <div className="max-h-40 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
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
            <Button size="sm" variant="secondary" disabled={disabled || !newTagInput.trim()} onClick={handleAddInput}>
              <Plus className="h-3.5 w-3.5" />
              添加
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] text-[var(--fg-muted)] mr-1">光影补词</span>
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
            rows={4}
            disabled={disabled}
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2.5 py-2 text-xs text-[var(--fg-primary)] focus:border-[var(--geist-blue)] focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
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
              取消
            </Button>
            <Button size="sm" variant="primary" disabled={disabled} onClick={() => void handleSave()}>
              <Save className="h-3.5 w-3.5" />
              保存标签
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
