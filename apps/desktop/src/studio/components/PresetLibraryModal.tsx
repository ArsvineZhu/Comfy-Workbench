import { useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { InfoTip } from "@/components/ui/tooltip";
import { cn, errorMessage } from "@/lib/utils";
import type { PresetSummary, PromptBasePreset } from "@/studio/contracts/document";
import { createPreset, tokensFromRaw } from "@/studio/document/model";
import { useI18n } from "@/i18n";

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
  const { t } = useI18n();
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
      onNotify(t("studio.presetNameRequired"), "error");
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
      onNotify(t("studio.presetSaved"));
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
          <DialogTitle>{t("studio.presetLibrary")}</DialogTitle>
          <DialogDescription>{t("studio.presetLibraryHelp")}</DialogDescription>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[220px_1fr] gap-4">
          <div className="space-y-2 border-r border-[var(--border-hairline)] pr-3">
            <Button size="sm" variant="secondary" className="w-full" onClick={startNew}>
              <Plus className="h-3.5 w-3.5" />
              {t("studio.newPreset")}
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
                <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.presetName")}</label>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("studio.presetNameExample")} />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.presetNotes")}</label>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("studio.optionalDescription")} />
              </div>
            </div>

            <div className="space-y-1">
              <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fg-secondary)]">
                <span>{t("studio.positiveStyle")}</span>
                <InfoTip text={t("studio.commaSeparatedTags")} />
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
                <span>{t("studio.baseNegative")}</span>
                <InfoTip text={t("studio.commaSeparatedTags")} />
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
                    {t("studio.deletePreset")}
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
                    {t("studio.applyPreset")}
                  </Button>
                ) : null}
              </div>

              <Button size="sm" variant="primary" shape="pill" disabled={saving} onClick={() => void handleSave()}>
                {saving ? t("studio.saving") : t("studio.savePreset")}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
