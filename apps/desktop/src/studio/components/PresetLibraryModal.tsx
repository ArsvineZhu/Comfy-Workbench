import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { InfoTip } from "@/components/ui/tooltip";
import { cn, errorMessage } from "@/lib/utils";
import type { PresetSummary, PromptBasePreset } from "@/studio/contracts/document";
import { createPreset, tokensFromRaw } from "@/studio/document/model";

interface PresetLibraryModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presets: PresetSummary[];
  presetsById: Map<string, PromptBasePreset>;
  activePresetId: string | null;
  onSelectPresetForCollection: (id: string) => void;
  onSavePreset: (preset: PromptBasePreset, isNew: boolean) => Promise<PromptBasePreset>;
  onDeletePreset: (id: string) => Promise<void>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function PresetLibraryModal({
  open,
  onOpenChange,
  presets,
  presetsById,
  activePresetId,
  onSelectPresetForCollection,
  onSavePreset,
  onDeletePreset,
  onNotify,
}: PresetLibraryModalProps) {
  const [selectedId, setSelectedId] = useState<string | null>(activePresetId);
  const [editingNew, setEditingNew] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [styleRaw, setStyleRaw] = useState("");
  const [negativeRaw, setNegativeRaw] = useState("");
  const [saving, setSaving] = useState(false);
  const wasOpenRef = useRef(false);

  const loadPresetIntoDraft = (existing: PromptBasePreset | undefined) => {
    if (existing) {
      setSelectedId(existing.id);
      setEditingNew(false);
      setTitle(existing.title);
      setDescription(existing.description);
      setStyleRaw(existing.styleTokens.map((t) => t.raw).join(", "));
      setNegativeRaw(existing.negativeTokens.map((t) => t.raw).join(", "));
    } else {
      setSelectedId(null);
      setEditingNew(true);
      setTitle("");
      setDescription("");
      setStyleRaw("masterpiece, best quality");
      setNegativeRaw("lowres, bad anatomy");
    }
  };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = true;
    const targetId = activePresetId ?? presets[0]?.id ?? null;
    loadPresetIntoDraft(targetId ? presetsById.get(targetId) : undefined);
  }, [activePresetId, open, presets, presetsById]);

  const startNew = () => {
    loadPresetIntoDraft(undefined);
  };

  const handleSave = async () => {
    if (!title.trim()) {
      onNotify("请输入预设名称", "error");
      return;
    }
    setSaving(true);
    try {
      const existing = selectedId ? presetsById.get(selectedId) : undefined;
      const base = existing ?? createPreset({ title: title.trim() });
      const payload: PromptBasePreset = {
        ...base,
        title: title.trim(),
        description: description.trim(),
        styleTokens: tokensFromRaw(styleRaw, { kind: "manual" }),
        negativeTokens: tokensFromRaw(negativeRaw, { kind: "manual" }),
      };
      const saved = await onSavePreset(payload, editingNew || !existing);
      setSelectedId(saved.id);
      setEditingNew(false);
      onNotify("基底预设已保存");
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto space-y-4">
        <div>
          <DialogTitle>画风与基底预设库</DialogTitle>
          <DialogDescription>可重用的质量词、画风与通用负面词预设，可供多个合集共同继承。</DialogDescription>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[220px_1fr] gap-4">
          <div className="space-y-2 border-r border-[var(--border-hairline)] pr-3">
            <Button size="sm" variant="secondary" className="w-full" onClick={startNew}>
              <Plus className="h-3.5 w-3.5" />
              新建预设
            </Button>
            <div className="space-y-1 max-h-72 overflow-y-auto">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    const loaded = presetsById.get(p.id);
                    if (loaded) {
                      loadPresetIntoDraft(loaded);
                    }
                  }}
                  className={cn(
                    "w-full rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                    selectedId === p.id && !editingNew
                      ? "bg-[var(--sidebar-active)] text-[var(--geist-blue)] font-medium"
                      : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
                  )}
                >
                  <div className="truncate">{p.title}</div>
                  {p.description ? (
                    <div className="truncate text-[10px] text-[var(--fg-muted)]">{p.description}</div>
                  ) : null}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--fg-secondary)]">预设名称</label>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如 Illus VPred 通用底" />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--fg-secondary)]">说明备注</label>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="可选描述" />
              </div>
            </div>

            <div className="space-y-1">
              <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fg-secondary)]">
                <span>正面画风与质量词</span>
                <InfoTip text="多个词条用英文逗号分隔" />
              </label>
              <Textarea
                rows={4}
                value={styleRaw}
                onChange={(e) => setStyleRaw(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1">
              <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fg-secondary)]">
                <span>基础负面提示词</span>
                <InfoTip text="多个词条用英文逗号分隔" />
              </label>
              <Textarea
                rows={4}
                value={negativeRaw}
                onChange={(e) => setNegativeRaw(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-hairline)]">
              <div className="flex items-center gap-1.5">
                {!editingNew && selectedId ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => void onDeletePreset(selectedId).then(() => startNew())}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    删除预设
                  </Button>
                ) : null}
                {!editingNew && selectedId ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      onSelectPresetForCollection(selectedId);
                      onOpenChange(false);
                    }}
                  >
                    应用到当前合集
                  </Button>
                ) : null}
              </div>

              <Button size="sm" variant="primary" shape="pill" disabled={saving} onClick={() => void handleSave()}>
                {saving ? "保存中…" : "保存预设"}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
