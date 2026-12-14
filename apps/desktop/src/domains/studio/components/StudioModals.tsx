import { useEffect, useRef, useState } from "react";
import { Download, Plus, Trash2, Upload } from "lucide-react";
import type {
  CollectionBundle, CollectionSummary, LintRule, LintRulesDocument, PromptBasePreset, StoredCollection,
  StoredPreset,
} from "@comfy-workbench/protocol";
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Select,
  SelectContent, SelectItem, SelectTrigger, SelectValue, Slider, Switch, cn,
} from "../../../ui";
import { createBasePreset, mintStudioId, tokensFromCommaList } from "../model/studioDocument";
import { formatWorkbenchErrorMessage, shortModelLabel, useStudioText } from "../model/studioText";

export function PresetLibraryModal({
  open,
  onOpenChange,
  presets,
  activePresetId,
  loraChoices,
  onApplyPresetToCollection,
  onSavePreset,
  onDeletePreset,
  onNotify,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly presets: readonly StoredPreset[];
  readonly activePresetId?: string;
  readonly loraChoices: readonly string[];
  readonly onApplyPresetToCollection: (presetId: string) => void;
  readonly onSavePreset: (preset: PromptBasePreset, expectedRevision?: string) => Promise<StoredPreset>;
  readonly onDeletePreset: (id: string) => Promise<void>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}): React.JSX.Element {
  const { tr } = useStudioText();
  const [selectedId, setSelectedId] = useState<string | null>(activePresetId ?? presets[0]?.preset.id ?? null);
  const selectedStored = presets.find((p) => p.preset.id === selectedId) ?? null;
  const [title, setTitle] = useState("");
  const [styleRaw, setStyleRaw] = useState("masterpiece, best quality");
  const [negativeRaw, setNegativeRaw] = useState("lowres, bad anatomy, worst quality");
  const [styleLoraName, setStyleLoraName] = useState("");
  const [styleLoraStrength, setStyleLoraStrength] = useState(1.0);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (selectedStored) {
      setTitle(selectedStored.preset.title);
      setStyleRaw(selectedStored.preset.styleTokens.map((t) => t.raw).join(", "));
      setNegativeRaw(selectedStored.preset.negativeTokens.map((t) => t.raw).join(", "));
      setStyleLoraName(selectedStored.preset.styleLora?.name ?? "");
      setStyleLoraStrength(selectedStored.preset.styleLora?.strength ?? 1.0);
    } else {
      setTitle("");
      setStyleRaw("masterpiece, best quality");
      setNegativeRaw("lowres, bad anatomy, worst quality");
      setStyleLoraName("");
      setStyleLoraStrength(1.0);
    }
  }, [selectedStored]);
  const handleSave = async () => {
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      onNotify(tr("studio.presetNameRequired", "Enter a preset name"), "error");
      return;
    }
    setSaving(true);
    try {
      const base = selectedStored?.preset ?? createBasePreset({ title: cleanTitle });
      const payload: PromptBasePreset = {
        kind: "prompt-ide.preset",
        id: base.id,
        title: cleanTitle,
        styleTokens: tokensFromCommaList(styleRaw),
        negativeTokens: tokensFromCommaList(negativeRaw),
        ...(styleLoraName.trim()
          ? { styleLora: { name: styleLoraName.trim(), strength: styleLoraStrength } }
          : {}),
      };
      const saved = await onSavePreset(payload, selectedStored?.revision);
      setSelectedId(saved.preset.id);
      onNotify(tr("studio.presetSaved", "Base preset saved"));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-preset-dialog">
        <DialogHeader>
          <DialogTitle>{tr("studio.presetLibrary", "Style and base preset library")}</DialogTitle>
          <DialogDescription>
            {tr("studio.presetLibraryHelp", "Reusable quality, style, and negative prompt presets inherited by collections.")}
          </DialogDescription>
        </DialogHeader>
        <div className="studio-preset-dialog__grid">
          <div className="studio-preset-dialog__list">
            <Button size="sm" variant="secondary" onClick={() => setSelectedId(null)}>
              <Plus className="h-3.5 w-3.5" />
              <span>{tr("studio.newPreset", "New preset")}</span>
            </Button>
            {presets.map((sp) => (
              <button
                key={sp.preset.id}
                type="button"
                onClick={() => setSelectedId(sp.preset.id)}
                className={cn("studio-preset-row", selectedId === sp.preset.id && "studio-preset-row--active")}
              >
                <span className="truncate">{sp.preset.title}</span>
              </button>
            ))}
          </div>
          <div className="studio-preset-dialog__editor">
            <div className="studio-form-field">
              <span>{tr("studio.presetName", "Preset name")}</span>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={tr("studio.presetNameExample", "e.g. NoobAI V-Pred Base")}
              />
            </div>
            <div className="studio-form-field">
              <div className="studio-form-field__head">
                <span>{tr("studio.styleLora", "Optional Style LoRA")}</span>
                {styleLoraName ? <span className="font-mono text-[11px]">{styleLoraStrength.toFixed(2)}×</span> : null}
              </div>
              {loraChoices.length > 0 ? (
                <Select
                  value={styleLoraName || "__none__"}
                  onValueChange={(v) => setStyleLoraName(v === "__none__" ? "" : v)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">{tr("studio.none", "None")}</SelectItem>
                    {loraChoices.map((l) => (
                      <SelectItem key={l} value={l}>{shortModelLabel(l) || l}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  value={styleLoraName}
                  onChange={(e) => setStyleLoraName(e.target.value)}
                  placeholder="style_lora.safetensors (optional)"
                  className="font-mono text-xs"
                />
              )}
              {styleLoraName ? (
                <Slider
                  value={styleLoraStrength}
                  min={-1.5}
                  max={2.0}
                  step={0.05}
                  aria-label="Preset style LoRA weight"
                  onValueChange={setStyleLoraStrength}
                />
              ) : null}
            </div>
            <div className="studio-form-field">
              <span>{tr("studio.positiveStyle", "Positive style & quality tags")}</span>
              <textarea
                rows={3}
                value={styleRaw}
                onChange={(e) => setStyleRaw(e.target.value)}
                className="studio-textarea font-mono"
              />
            </div>
            <div className="studio-form-field">
              <span>{tr("studio.baseNegative", "Base negative prompt")}</span>
              <textarea
                rows={3}
                value={negativeRaw}
                onChange={(e) => setNegativeRaw(e.target.value)}
                className="studio-textarea font-mono"
              />
            </div>
            <div className="studio-preset-dialog__footer">
              <div className="flex items-center gap-2">
                {selectedStored ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={saving}
                    onClick={() =>
                      void onDeletePreset(selectedStored.preset.id)
                        .then(() => setSelectedId(null))
                        .catch((err) => onNotify(formatWorkbenchErrorMessage(err), "error"))
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{tr("studio.deletePreset", "Delete")}</span>
                  </Button>
                ) : null}
                {selectedStored ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      onApplyPresetToCollection(selectedStored.preset.id);
                      onOpenChange(false);
                    }}
                  >
                    {tr("studio.applyPreset", "Apply to current collection")}
                  </Button>
                ) : null}
              </div>
              <Button size="sm" variant="primary" shape="pill" disabled={saving} onClick={() => void handleSave()}>
                {saving ? tr("studio.saving", "Saving…") : tr("studio.savePreset", "Save preset")}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function BundleImportExportModal({
  open,
  onOpenChange,
  collections,
  presetsCount,
  onExportBundle,
  onImportBundle,
  onNotify,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly collections: readonly CollectionSummary[];
  readonly presetsCount: number;
  readonly onExportBundle: (ids?: readonly string[]) => Promise<CollectionBundle>;
  readonly onImportBundle: (bundle: CollectionBundle) => Promise<{ readonly collections: readonly StoredCollection[] }>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}): React.JSX.Element {
  const { tr } = useStudioText();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const handleDownloadBundle = async () => {
    setBusy(true);
    try {
      const bundle = await onExportBundle();
      const jsonText = JSON.stringify(bundle, null, 2);
      if (typeof document !== "undefined" && typeof URL.createObjectURL === "function") {
        const blob = new Blob([jsonText], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = "comfy-workbench-collections.json";
        anchor.click();
        URL.revokeObjectURL(url);
      }
      onNotify(
        tr("studio.bundleExported", "Exported {collections} collections and {presets} presets", { collections: bundle.collections.length, presets: bundle.presets?.length ?? 0, }),
      );
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const handleUploadFile = async (file: File) => {
    setBusy(true);
    try {
      const rawText = await file.text();
      const parsed = JSON.parse(rawText) as CollectionBundle;
      const res = await onImportBundle(parsed);
      onNotify(
        tr("studio.bundleImported", "Imported {added} collections", { added: res.collections.length, skipped: 0, }),
      );
      onOpenChange(false);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{tr("studio.bundleTitle", "Portable Collection Bundle")}</DialogTitle>
          <DialogDescription>
            {tr("studio.bundleDescription", "Export or import collections and linked base presets as a portable JSON bundle.")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="studio-panel-card">
            <div className="text-xs font-semibold">{tr("studio.exportAll", "Export everything")}</div>
            <div className="text-[11px] text-[var(--fg-muted)]">
              {collections.length} collections · {presetsCount} presets
            </div>
            <Button size="sm" variant="primary" shape="pill" disabled={busy} onClick={() => void handleDownloadBundle()}>
              <Download className="h-3.5 w-3.5" />
              <span>{tr("studio.downloadBundle", "Download JSON bundle")}</span>
            </Button>
          </div>
          <div className="studio-panel-card">
            <div className="text-xs font-semibold">{tr("studio.importFromFile", "Import from file")}</div>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleUploadFile(file);
                e.target.value = "";
              }}
            />
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" />
              <span>{tr("studio.selectBundle", "Choose a JSON bundle…")}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function LintRulesModal({
  open,
  onOpenChange,
  lintRules,
  onSaveLintRules,
  onNotify,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly lintRules: LintRulesDocument | null;
  readonly onSaveLintRules: (doc: LintRulesDocument) => Promise<LintRulesDocument>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}): React.JSX.Element {
  const { tr } = useStudioText();
  const [exemptRaw, setExemptRaw] = useState("");
  const [rules, setRules] = useState<readonly LintRule[]>([]);
  const [newLabel, setNewLabel] = useState("");
  const [newKind, setNewKind] = useState<"mutuallyExclusive" | "contradiction">("mutuallyExclusive");
  const [leftRaw, setLeftRaw] = useState("");
  const [rightRaw, setRightRaw] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (open && lintRules) {
      setExemptRaw(lintRules.exemptPatterns.join(", "));
      setRules([...lintRules.rules]);
    }
  }, [lintRules, open]);
  const handleAddRule = () => {
    const cleanLabel = newLabel.trim();
    if (!cleanLabel) {
      onNotify(tr("studio.ruleNameRequired", "Enter a rule name"), "error");
      return;
    }
    const leftList = leftRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const rightList = rightRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (newKind === "mutuallyExclusive") {
      if (leftList.length < 2) {
        onNotify(tr("studio.exclusiveRuleMin", "An exclusion rule needs at least two comma-separated tags"), "error");
        return;
      }
      setRules((prev) => [
        ...prev,
        { id: mintStudioId("rule"), kind: "mutuallyExclusive", label: cleanLabel, severity: "warning", tags: leftList, enabled: true },
      ]);
    } else {
      if (leftList.length === 0 || rightList.length === 0) {
        onNotify(tr("studio.contradictionRuleRequired", "Enter tags on both sides of the contradiction rule"), "error");
        return;
      }
      setRules((prev) => [
        ...prev,
        { id: mintStudioId("rule"), kind: "contradiction", label: cleanLabel, severity: "warning", left: leftList, right: rightList, enabled: true },
      ]);
    }
    setNewLabel("");
    setLeftRaw("");
    setRightRaw("");
  };
  const handleSave = async () => {
    setSaving(true);
    try {
      const exemptPatterns = exemptRaw.split(",").map((s) => s.trim()).filter(Boolean);
      await onSaveLintRules({ exemptPatterns, rules });
      onNotify(tr("studio.rulesSaved", "Conflict rules saved"));
      onOpenChange(false);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="studio-rules-dialog">
        <DialogHeader>
          <DialogTitle>{tr("studio.lintRules", "Semantic conflict rules")}</DialogTitle>
          <DialogDescription>
            {tr("studio.lintRulesDescription", "Configure mutually exclusive sets, contradiction pairs, and regex exemptions.")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="studio-form-field">
            <span>{tr("studio.exceptionPatterns", "Exempt regex patterns")}</span>
            <Input
              value={exemptRaw}
              onChange={(e) => setExemptRaw(e.target.value)}
              placeholder="^lora:, ^score_"
              className="font-mono text-xs"
            />
          </div>
          <div className="studio-rules-list">
            {rules.map((rule) => (
              <div key={rule.id} className="studio-rule-row">
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium">{rule.label}</div>
                  <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                    {rule.kind === "mutuallyExclusive"
                      ? (rule.tags ?? []).join(" | ")
                      : `${(rule.left ?? []).join(", ")} ↔ ${(rule.right ?? []).join(", ")}`}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    checked={rule.enabled}
                    aria-label={`Enable ${rule.label}`}
                    onCheckedChange={(checked) =>
                      setRules((prev) => prev.map((r) => (r.id === rule.id ? { ...r, enabled: checked } : r)))
                    }
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Delete ${rule.label}`}
                    onClick={() => setRules((prev) => prev.filter((r) => r.id !== rule.id))}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <div className="studio-panel-card">
            <div className="text-xs font-semibold">{tr("studio.addCustomRule", "Add custom rule")}</div>
            <div className="studio-llm-grid">
              <Input
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder={tr("studio.ruleName", "Rule name")}
              />
              <Select value={newKind} onValueChange={(v) => setNewKind(v as "mutuallyExclusive" | "contradiction")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mutuallyExclusive">{tr("studio.mutuallyExclusive", "Mutually exclusive set")}</SelectItem>
                  <SelectItem value="contradiction">{tr("studio.contradictoryGroups", "Contradictory groups")}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={leftRaw}
                onChange={(e) => setLeftRaw(e.target.value)}
                placeholder={
                  newKind === "mutuallyExclusive"
                    ? tr("studio.exclusiveRuleInput", "Tags, comma-separated")
                    : tr("studio.leftRuleInput", "Left tags, comma-separated")
                }
                className="font-mono text-xs"
              />
              {newKind === "contradiction" ? (
                <Input
                  value={rightRaw}
                  onChange={(e) => setRightRaw(e.target.value)}
                  placeholder={tr("studio.rightRuleInput", "Right tags, comma-separated")}
                  className="font-mono text-xs"
                />
              ) : null}
            </div>
            <Button size="sm" variant="secondary" onClick={handleAddRule}>
              <Plus className="h-3.5 w-3.5" />
              <span>{tr("studio.addToList", "Add to list")}</span>
            </Button>
          </div>
        </div>
        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            {tr("studio.cancel", "Cancel")}
          </Button>
          <Button size="sm" variant="primary" shape="pill" disabled={saving} onClick={() => void handleSave()}>
            {saving ? tr("studio.saving", "Saving…") : tr("studio.saveRules", "Save rules")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
