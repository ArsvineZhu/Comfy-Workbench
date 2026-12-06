import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { InfoTip } from "@/components/ui/tooltip";
import { WorkspaceLoading } from "@/components/WorkspaceLoading";
import { cn, errorMessage } from "@/lib/utils";
import type { PresetSummary, PromptBasePreset, StoredPresetResponse } from "@/studio/contracts/document";
import { createPreset, tokensFromRaw } from "@/studio/document/model";
import { studioQueries } from "@/studio/queries";
import { useI18n } from "@/i18n";

interface PresetLibraryModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presets: PresetSummary[];
  activePresetId: string | null;
  onSelectPresetForCollection: (id: string) => void;
  onSavePreset: (preset: PromptBasePreset, revision?: string) => Promise<StoredPresetResponse>;
  onDeletePreset: (id: string) => Promise<void>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function PresetLibraryModal({
  open,
  onOpenChange,
  presets,
  activePresetId,
  onSelectPresetForCollection,
  onSavePreset,
  onDeletePreset,
  onNotify,
}: PresetLibraryModalProps) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(activePresetId ?? presets[0]?.id ?? null);
  const selected = useQuery({ ...studioQueries.preset(selectedId ?? ""), enabled: Boolean(selectedId) });
  const preset = selected.data?.preset;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto space-y-4">
        <div>
          <DialogTitle>{t("studio.presetLibrary")}</DialogTitle>
          <DialogDescription>{t("studio.presetLibraryHelp")}</DialogDescription>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-[220px_1fr] gap-4">
          <div className="space-y-2 border-r border-[var(--border-hairline)] pr-3">
            <Button size="sm" variant="secondary" className="w-full" onClick={() => setSelectedId(null)}>
              <Plus className="h-3.5 w-3.5" />
              {t("studio.newPreset")}
            </Button>
            <div className="space-y-1 max-h-72 overflow-y-auto">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setSelectedId(p.id)}
                  className={cn(
                    "w-full rounded-lg px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                    selectedId === p.id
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

          {selectedId && !preset ? (
            selected.isError ? (
              <div className="space-y-2 text-xs text-[var(--fg-secondary)]" role="alert">
                <p>{errorMessage(selected.error)}</p>
                <Button size="sm" variant="secondary" onClick={() => void selected.refetch()}>{t("studio.retry")}</Button>
              </div>
            ) : <WorkspaceLoading />
          ) : (
            <PresetEditor
              key={selectedId ?? "new"}
              preset={preset}
              revision={selected.data?.revision}
              onApply={() => {
                if (selectedId) onSelectPresetForCollection(selectedId);
                onOpenChange(false);
              }}
              onSave={async (payload, revision) => {
                const saved = await onSavePreset(payload, revision);
                setSelectedId((current) => current === selectedId ? saved.preset.id : current);
                return saved.revision;
              }}
              onDelete={async (id) => {
                await onDeletePreset(id);
                setSelectedId((current) => current === id ? null : current);
              }}
              onNotify={onNotify}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface PresetEditorProps {
  preset?: PromptBasePreset;
  revision?: string;
  onApply: () => void;
  onSave: (preset: PromptBasePreset, revision?: string) => Promise<string>;
  onDelete: (id: string) => Promise<void>;
  onNotify: PresetLibraryModalProps["onNotify"];
}

function PresetEditor({ preset, revision, onApply, onSave, onDelete, onNotify }: PresetEditorProps) {
  const { t } = useI18n();
  const [title, setTitle] = useState(preset?.title ?? "");
  const [description, setDescription] = useState(preset?.description ?? "");
  const [styleRaw, setStyleRaw] = useState(() => preset?.styleTokens.map((token) => token.raw).join(", ") ?? "masterpiece, best quality");
  const [negativeRaw, setNegativeRaw] = useState(() => preset?.negativeTokens.map((token) => token.raw).join(", ") ?? "lowres, bad anatomy");
  const [draftRevision, setDraftRevision] = useState(revision);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (!title.trim()) {
      onNotify(t("studio.presetNameRequired"), "error");
      return;
    }
    setSaving(true);
    try {
      const savedRevision = await onSave({
        ...(preset ?? createPreset({ title: title.trim() })),
        title: title.trim(),
        description: description.trim(),
        styleTokens: tokensFromRaw(styleRaw, { kind: "manual" }),
        negativeTokens: tokensFromRaw(negativeRaw, { kind: "manual" }),
      }, draftRevision);
      setDraftRevision(savedRevision);
      onNotify(t("studio.presetSaved"));
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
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
          {preset ? (
            <Button
              size="sm"
              variant="destructive"
              disabled={saving}
              onClick={() => void onDelete(preset.id).catch((err) => onNotify(errorMessage(err), "error"))}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t("studio.deletePreset")}
            </Button>
          ) : null}
          {preset ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={onApply}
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
  );
}
