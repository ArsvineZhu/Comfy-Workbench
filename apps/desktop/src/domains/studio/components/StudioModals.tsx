import { useRef, useState } from "react";
import { Download, Plus, Trash2, Upload } from "lucide-react";
import type {
  CollectionBundle,
  CollectionSummary,
  LintRule,
  LintRulesDocument,
  PromptBasePreset,
  StoredCollection,
  StoredPreset,
} from "@comfy-workbench/protocol";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Slider,
  Switch,
  cn,
} from "../../../ui";
import { createBasePreset, mintStudioId, tokensFromCommaList } from "../model/studioDocument";
import { formatWorkbenchErrorMessage, shortModelLabel, useStudioText } from "../model/studioText";

interface PresetFormDraft {
  readonly presetKey: string;
  readonly title: string;
  readonly styleRaw: string;
  readonly negativeRaw: string;
  readonly styleLoraName: string;
  readonly styleLoraStrength: number;
}

function buildPresetFormDraft(presetKey: string, stored: StoredPreset | null): PresetFormDraft {
  if (stored) {
    return {
      presetKey,
      title: stored.preset.title,
      styleRaw: stored.preset.styleTokens.map((tok) => tok.raw).join(", "),
      negativeRaw: stored.preset.negativeTokens.map((tok) => tok.raw).join(", "),
      styleLoraName: stored.preset.styleLora?.name ?? "",
      styleLoraStrength: stored.preset.styleLora?.strength ?? 1.0,
    };
  }
  return {
    presetKey,
    title: "",
    styleRaw: "masterpiece, best quality",
    negativeRaw: "lowres, bad anatomy, worst quality",
    styleLoraName: "",
    styleLoraStrength: 1.0,
  };
}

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
  readonly onSavePreset: (
    preset: PromptBasePreset,
    expectedRevision?: string,
  ) => Promise<StoredPreset>;
  readonly onDeletePreset: (id: string) => Promise<void>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}): React.JSX.Element {
  const { t } = useStudioText();
  const [selectedId, setSelectedId] = useState<string | null>(
    activePresetId ?? presets[0]?.preset.id ?? null,
  );
  const selectedStored = presets.find((p) => p.preset.id === selectedId) ?? null;
  const presetKey = selectedStored
    ? `${selectedStored.preset.id}:${selectedStored.revision}`
    : "__new__";

  const [editedDraft, setEditedDraft] = useState<PresetFormDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const draft =
    editedDraft?.presetKey === presetKey
      ? editedDraft
      : buildPresetFormDraft(presetKey, selectedStored);

  const patchDraft = (patch: Partial<Omit<PresetFormDraft, "presetKey">>) => {
    setEditedDraft({ ...draft, ...patch });
  };

  const handleSave = async () => {
    const cleanTitle = draft.title.trim();
    if (!cleanTitle) {
      onNotify(t("studio.presetNameRequired"), "error");
      return;
    }
    setSaving(true);
    try {
      const base = selectedStored?.preset ?? createBasePreset({ title: cleanTitle });
      const payload: PromptBasePreset = {
        kind: "prompt-ide.preset",
        id: base.id,
        title: cleanTitle,
        styleTokens: tokensFromCommaList(draft.styleRaw),
        negativeTokens: tokensFromCommaList(draft.negativeRaw),
        ...(draft.styleLoraName.trim()
          ? { styleLora: { name: draft.styleLoraName.trim(), strength: draft.styleLoraStrength } }
          : {}),
      };
      const saved = await onSavePreset(payload, selectedStored?.revision);
      setEditedDraft(null);
      setSelectedId(saved.preset.id);
      onNotify(t("studio.presetSaved"));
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
          <DialogTitle>{t("studio.presetLibrary")}</DialogTitle>
          <DialogDescription>{t("studio.presetLibraryHelp")}</DialogDescription>
        </DialogHeader>
        <div className="studio-preset-dialog__grid">
          <div className="studio-preset-dialog__list">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setEditedDraft(null);
                setSelectedId(null);
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("studio.newPreset")}</span>
            </Button>
            {presets.map((sp) => (
              <button
                key={sp.preset.id}
                type="button"
                onClick={() => {
                  setEditedDraft(null);
                  setSelectedId(sp.preset.id);
                }}
                className={cn(
                  "studio-preset-row",
                  selectedId === sp.preset.id && "studio-preset-row--active",
                )}
              >
                <span className="truncate">{sp.preset.title}</span>
              </button>
            ))}
          </div>
          <div className="studio-preset-dialog__editor">
            <div className="studio-form-field">
              <span>{t("studio.presetName")}</span>
              <Input
                value={draft.title}
                onChange={(e) => patchDraft({ title: e.target.value })}
                placeholder={t("studio.presetNameExample")}
              />
            </div>
            <div className="studio-form-field">
              <div className="studio-form-field__head">
                <span>{t("studio.styleLora")}</span>
                {draft.styleLoraName ? (
                  <span className="font-mono text-[11px]">
                    {draft.styleLoraStrength.toFixed(2)}×
                  </span>
                ) : null}
              </div>
              {loraChoices.length > 0 ? (
                <Select
                  value={draft.styleLoraName || "__none__"}
                  onValueChange={(v) => patchDraft({ styleLoraName: v === "__none__" ? "" : v })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">{t("studio.none")}</SelectItem>
                    {loraChoices.map((l) => (
                      <SelectItem key={l} value={l}>
                        {shortModelLabel(l) || l}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  value={draft.styleLoraName}
                  onChange={(e) => patchDraft({ styleLoraName: e.target.value })}
                  placeholder={t("studio.styleLoraOptionalPlaceholder")}
                  className="font-mono text-xs"
                />
              )}
              {draft.styleLoraName ? (
                <Slider
                  value={draft.styleLoraStrength}
                  min={-1.5}
                  max={2.0}
                  step={0.05}
                  aria-label={t("studio.presetStyleLoraWeightAria")}
                  onValueChange={(styleLoraStrength) => patchDraft({ styleLoraStrength })}
                />
              ) : null}
            </div>
            <div className="studio-form-field">
              <span>{t("studio.positiveStyle")}</span>
              <textarea
                rows={3}
                value={draft.styleRaw}
                onChange={(e) => patchDraft({ styleRaw: e.target.value })}
                className="studio-textarea font-mono"
              />
            </div>
            <div className="studio-form-field">
              <span>{t("studio.baseNegative")}</span>
              <textarea
                rows={3}
                value={draft.negativeRaw}
                onChange={(e) => patchDraft({ negativeRaw: e.target.value })}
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
                        .then(() => {
                          setEditedDraft(null);
                          setSelectedId(null);
                        })
                        .catch((err) => onNotify(formatWorkbenchErrorMessage(err), "error"))
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t("studio.deletePreset")}</span>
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
                    {t("studio.applyPreset")}
                  </Button>
                ) : null}
              </div>
              <Button
                size="sm"
                variant="primary"
                shape="pill"
                disabled={saving}
                onClick={() => void handleSave()}
              >
                {saving ? t("studio.saving") : t("studio.savePreset")}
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
  readonly onImportBundle: (
    bundle: CollectionBundle,
  ) => Promise<{ readonly collections: readonly StoredCollection[] }>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}): React.JSX.Element {
  const { t } = useStudioText();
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
        t("studio.bundleExported", {
          collections: bundle.collections.length,
          presets: bundle.presets?.length ?? 0,
        }),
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
        t("studio.bundleImported", {
          added: res.collections.length,
          skipped: 0,
        }),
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
          <DialogTitle>{t("studio.bundleTitle")}</DialogTitle>
          <DialogDescription>{t("studio.bundleDescription")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="studio-panel-card">
            <div className="text-xs font-semibold">{t("studio.exportAll")}</div>
            <div className="text-[11px] text-[var(--fg-muted)]">
              {t("studio.bundleCounts", {
                collections: collections.length,
                presets: presetsCount,
              })}
            </div>
            <Button
              size="sm"
              variant="primary"
              shape="pill"
              disabled={busy}
              onClick={() => void handleDownloadBundle()}
            >
              <Download className="h-3.5 w-3.5" />
              <span>{t("studio.downloadBundle")}</span>
            </Button>
          </div>
          <div className="studio-panel-card">
            <div className="text-xs font-semibold">{t("studio.importFromFile")}</div>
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
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              <span>{t("studio.selectBundle")}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface LintRulesDocDraft {
  readonly exemptRaw: string;
  readonly rules: readonly LintRule[];
}

interface NewRuleFormDraft {
  readonly label: string;
  readonly kind: "mutuallyExclusive" | "contradiction";
  readonly leftRaw: string;
  readonly rightRaw: string;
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
  const { t } = useStudioText();
  const [editedDoc, setEditedDoc] = useState<LintRulesDocDraft | null>(null);
  const [newRule, setNewRule] = useState<NewRuleFormDraft>({
    label: "",
    kind: "mutuallyExclusive",
    leftRaw: "",
    rightRaw: "",
  });
  const [saving, setSaving] = useState(false);

  const docDraft: LintRulesDocDraft = editedDoc ?? {
    exemptRaw: lintRules ? lintRules.exemptPatterns.join(", ") : "",
    rules: lintRules ? [...lintRules.rules] : [],
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) setEditedDoc(null);
    onOpenChange(nextOpen);
  };

  const handleAddRule = () => {
    const cleanLabel = newRule.label.trim();
    if (!cleanLabel) {
      onNotify(t("studio.ruleNameRequired"), "error");
      return;
    }
    const leftList = newRule.leftRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rightList = newRule.rightRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (newRule.kind === "mutuallyExclusive") {
      if (leftList.length < 2) {
        onNotify(t("studio.exclusiveRuleMin"), "error");
        return;
      }
      setEditedDoc({
        ...docDraft,
        rules: [
          ...docDraft.rules,
          {
            id: mintStudioId("rule"),
            kind: "mutuallyExclusive",
            label: cleanLabel,
            severity: "warning",
            tags: leftList,
            enabled: true,
          },
        ],
      });
    } else {
      if (leftList.length === 0 || rightList.length === 0) {
        onNotify(t("studio.contradictionRuleRequired"), "error");
        return;
      }
      setEditedDoc({
        ...docDraft,
        rules: [
          ...docDraft.rules,
          {
            id: mintStudioId("rule"),
            kind: "contradiction",
            label: cleanLabel,
            severity: "warning",
            left: leftList,
            right: rightList,
            enabled: true,
          },
        ],
      });
    }
    setNewRule((prev) => ({ ...prev, label: "", leftRaw: "", rightRaw: "" }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const exemptPatterns = docDraft.exemptRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await onSaveLintRules({ exemptPatterns, rules: docDraft.rules });
      setEditedDoc(null);
      onNotify(t("studio.rulesSaved"));
      onOpenChange(false);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="studio-rules-dialog">
        <DialogHeader>
          <DialogTitle>{t("studio.lintRules")}</DialogTitle>
          <DialogDescription>{t("studio.lintRulesDescription")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="studio-form-field">
            <span>{t("studio.exceptionPatterns")}</span>
            <Input
              value={docDraft.exemptRaw}
              onChange={(e) => setEditedDoc({ ...docDraft, exemptRaw: e.target.value })}
              placeholder={t("studio.exemptRegexPlaceholder")}
              className="font-mono text-xs"
            />
          </div>
          <div className="studio-rules-list">
            {docDraft.rules.map((rule) => (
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
                    aria-label={t("studio.enableRuleAria", { name: rule.label })}
                    onCheckedChange={(checked) =>
                      setEditedDoc({
                        ...docDraft,
                        rules: docDraft.rules.map((r) =>
                          r.id === rule.id ? { ...r, enabled: checked } : r,
                        ),
                      })
                    }
                  />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("studio.deleteRuleAria", { name: rule.label })}
                    onClick={() =>
                      setEditedDoc({
                        ...docDraft,
                        rules: docDraft.rules.filter((r) => r.id !== rule.id),
                      })
                    }
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
          <div className="studio-panel-card">
            <div className="text-xs font-semibold">{t("studio.addCustomRule")}</div>
            <div className="studio-llm-grid">
              <Input
                value={newRule.label}
                onChange={(e) => setNewRule((prev) => ({ ...prev, label: e.target.value }))}
                placeholder={t("studio.ruleName")}
              />
              <Select
                value={newRule.kind}
                onValueChange={(v) =>
                  setNewRule((prev) => ({
                    ...prev,
                    kind: v as "mutuallyExclusive" | "contradiction",
                  }))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mutuallyExclusive">{t("studio.mutuallyExclusive")}</SelectItem>
                  <SelectItem value="contradiction">{t("studio.contradictoryGroups")}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={newRule.leftRaw}
                onChange={(e) => setNewRule((prev) => ({ ...prev, leftRaw: e.target.value }))}
                placeholder={
                  newRule.kind === "mutuallyExclusive"
                    ? t("studio.exclusiveRuleInput")
                    : t("studio.leftRuleInput")
                }
                className="font-mono text-xs"
              />
              {newRule.kind === "contradiction" ? (
                <Input
                  value={newRule.rightRaw}
                  onChange={(e) => setNewRule((prev) => ({ ...prev, rightRaw: e.target.value }))}
                  placeholder={t("studio.rightRuleInput")}
                  className="font-mono text-xs"
                />
              ) : null}
            </div>
            <Button size="sm" variant="secondary" onClick={handleAddRule}>
              <Plus className="h-3.5 w-3.5" />
              <span>{t("studio.addToList")}</span>
            </Button>
          </div>
        </div>
        <DialogFooter>
          <Button size="sm" variant="ghost" onClick={() => handleOpenChange(false)}>
            {t("studio.cancel")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            shape="pill"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? t("studio.saving") : t("studio.saveRules")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
