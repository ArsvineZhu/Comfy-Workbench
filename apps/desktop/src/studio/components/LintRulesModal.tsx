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

interface LintRulesModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rulesDoc: LintRulesDocument | null;
  onSave: (doc: LintRulesDocument) => Promise<LintRulesDocument>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

export function LintRulesModal({ open, onOpenChange, rulesDoc, onSave, onNotify }: LintRulesModalProps) {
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
      onNotify("请输入规则名称", "error");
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
      onNotify("互斥规则至少需要两个逗号分隔的词条", "error");
      return;
    }
    if (created.kind === "contradiction" && (created.left.length === 0 || created.right.length === 0)) {
      onNotify("对立规则左右两组词条均不能为空", "error");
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
          <DialogTitle>语义冲突检查规则</DialogTitle>
          <DialogDescription>启用或自定义提示词互斥集合、对立词组及豁免通配符。</DialogDescription>
        </div>

        <div className="space-y-1.5">
          <label className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--fg-secondary)]">
            <span>豁免通配符</span>
            <InfoTip text="匹配通配符的词条不触发冲突提示，多个用逗号分隔" />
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
                <div className="font-medium text-[var(--fg-primary)]">{rule.label}</div>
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
          <div className="text-xs font-medium text-[var(--fg-primary)]">添加自定义规则</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="规则名称" />
            <Select
              value={newKind}
              onValueChange={(v) => setNewKind(v as "mutually-exclusive" | "contradiction")}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mutually-exclusive">单集合内互斥</SelectItem>
                <SelectItem value="contradiction">左右两组对立</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input
              value={newLeftTags}
              onChange={(e) => setNewLeftTags(e.target.value)}
              placeholder={newKind === "mutually-exclusive" ? "互斥词条，逗号分隔" : "左侧词条，逗号分隔"}
              className="font-mono"
            />
            {newKind === "contradiction" ? (
              <Input
                value={newRightTags}
                onChange={(e) => setNewRightTags(e.target.value)}
                placeholder="右侧对立词条，逗号分隔"
                className="font-mono"
              />
            ) : null}
          </div>
          <Button size="sm" variant="secondary" onClick={addRule}>
            <Plus className="h-3.5 w-3.5" />
            添加到列表
          </Button>
        </div>

        <div className="flex justify-end gap-2 border-t border-[var(--border-hairline)] pt-2">
          <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button size="sm" variant="primary" shape="pill" disabled={saving} onClick={() => void commit()}>
            {saving ? "保存中…" : "保存规则"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
