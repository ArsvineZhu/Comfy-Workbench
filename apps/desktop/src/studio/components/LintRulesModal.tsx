import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { InfoTip } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/utils";
import type { LintRule, LintRulesDocument } from "@/studio/contracts/intelligence";
import { createUuid } from "@/studio/document/model";
import { useI18n } from "@/i18n";
import { lintRuleText } from "@/studio/document/conflicts";

interface LintRulesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rulesDoc: LintRulesDocument | null;
  onSave: (doc: LintRulesDocument) => Promise<LintRulesDocument>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function LintRulesModal({ open, onOpenChange, rulesDoc, onSave, onNotify }: LintRulesModalProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<LintRulesDocument>({ version: 1, exemptPatterns: [], rules: [] });
  const [newLabel, setNewLabel] = useState("");
  const [newKind, setNewKind] = useState<"mutually-exclusive" | "contradiction">("mutually-exclusive");
  const [newLeftTags, setNewLeftTags] = useState("");
  const [newRightTags, setNewRightTags] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open && rulesDoc) {
      setDraft(structuredClone(rulesDoc));
    }
  }, [open, rulesDoc]);

  const addRule = () => {
    const label = newLabel.trim();
    const left = newLeftTags.split(",").map((s) => s.trim()).filter(Boolean);
    const right = newRightTags.split(",").map((s) => s.trim()).filter(Boolean);
    if (!label) {
      onNotify(t("studio.ruleNameRequired"), "error");
      return;
    }
    const created: LintRule =
      newKind === "mutually-exclusive"
        ? {
            id: `custom-${createUuid().slice(0, 8)}`,
            label,
            kind: "mutually-exclusive",
            severity: "warning",
            tags: left,
            enabled: true,
          }
        : {
            id: `custom-${createUuid().slice(0, 8)}`,
            label,
            kind: "contradiction",
            severity: "warning",
            left,
            right,
            enabled: true,
          };
    if (created.kind === "mutually-exclusive" && created.tags.length < 2) {
      onNotify(t("studio.exclusiveRuleMin"), "error");
      return;
    }
    if (created.kind === "contradiction" && (created.left.length === 0 || created.right.length === 0)) {
      onNotify(t("studio.contradictionRuleRequired"), "error");
      return;
    }
    setDraft((d) => ({ ...d, rules: [...d.rules, created] }));
    setNewLabel("");
    setNewLeftTags("");
    setNewRightTags("");
  };

  const commit = async () => {
    setSaving(true);
    try {
      await onSave(draft);
      onOpenChange(false);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto space-y-4">
        <div>
          <DialogTitle>{t("studio.lintRules")}</DialogTitle>
          <DialogDescription>{t("studio.lintRulesDescription")}</DialogDescription>
        </div>

        <div className="space-y-1.5">
          <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fg-secondary)]">
            <span>{t("studio.exceptionPatterns")}</span>
            <InfoTip text={t("studio.exceptionPatternInput")} />
          </label>
          <Input
            value={draft.exemptPatterns.join(", ")}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                exemptPatterns: e.target.value
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              }))
            }
            className="font-mono text-xs"
          />
        </div>

        <div className="max-h-60 space-y-2 overflow-y-auto pr-1">
          {draft.rules.map((rule) => (
            <div
              key={rule.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="font-medium text-[var(--fg-primary)]">{lintRuleText(rule, t).label}</div>
                <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                  {rule.kind === "mutually-exclusive"
                    ? rule.tags.join(" | ")
                    : `${rule.left.join(", ")} ↔ ${rule.right.join(", ")}`}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Switch
                  checked={rule.enabled}
                  onCheckedChange={(checked) =>
                    setDraft((d) => ({
                      ...d,
                      rules: d.rules.map((r) => (r.id === rule.id ? { ...r, enabled: checked } : r)),
                    }))
                  }
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  onClick={() => setDraft((d) => ({ ...d, rules: d.rules.filter((r) => r.id !== rule.id) }))}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/60 p-3 space-y-2">
          <div className="text-xs font-medium text-[var(--fg-primary)]">{t("studio.addCustomRule")}</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder={t("studio.ruleName")} />
            <Select
              value={newKind}
              onValueChange={(v) => setNewKind(v as "mutually-exclusive" | "contradiction")}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mutually-exclusive">{t("studio.mutuallyExclusive")}</SelectItem>
                <SelectItem value="contradiction">{t("studio.contradictoryGroups")}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input
              value={newLeftTags}
              onChange={(e) => setNewLeftTags(e.target.value)}
              placeholder={newKind === "mutually-exclusive" ? t("studio.exclusiveRuleInput") : t("studio.leftRuleInput")}
              className="font-mono"
            />
            {newKind === "contradiction" ? (
              <Input
                value={newRightTags}
                onChange={(e) => setNewRightTags(e.target.value)}
                placeholder={t("studio.rightRuleInput")}
                className="font-mono"
              />
            ) : null}
          </div>
          <Button size="sm" variant="secondary" onClick={addRule}>
            <Plus className="h-3.5 w-3.5" />
            {t("studio.addToList")}
          </Button>
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] pt-2">
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            {t("studio.cancel")}
          </Button>
          <Button size="sm" variant="primary" shape="pill" disabled={saving} onClick={() => void commit()}>
            {saving ? t("studio.saving") : t("studio.saveRules")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
