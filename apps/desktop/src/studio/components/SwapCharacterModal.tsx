import { useEffect, useMemo, useState } from "react";
import { Check, Sparkles, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { SearchInput } from "@/components/ui/search-input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { cn, errorMessage, shortModelName } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type { PromptCollection } from "@/studio/contracts/document";
import type { ModelCatalogItem } from "@/studio/contracts/media";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { normalizeTokenKey, splitRawPrompt } from "@/studio/document/raw";
import { findCharacterLoraControl } from "@/studio/lib/workflowControls";
import type { SwapCharacterOptions } from "@/studio/lib/workflowState";
import { useI18n } from "@/i18n";

interface SwapCharacterModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collection: PromptCollection;
  controls: WorkflowControlField[];
  currentCharacterLora: string;
  currentCharacterStrength: number;
  onConfirm: (opts: SwapCharacterOptions) => Promise<void>;
  onNotify: (msg: string, tone?: "default" | "error") => void;
}

interface LoraOption {
  value: string;
  label: string;
  triggerWords: string[];
}

export function SwapCharacterModal({
  open,
  onOpenChange,
  collection,
  controls,
  currentCharacterLora,
  currentCharacterStrength,
  onConfirm,
  onNotify,
}: SwapCharacterModalProps) {
  const { t } = useI18n();
  const [title, setTitle] = useState("");
  const [characterLora, setCharacterLora] = useState("");
  const [characterStrength, setCharacterStrength] = useState("1");
  const [triggersRaw, setTriggersRaw] = useState("");
  const [characterRaw, setCharacterRaw] = useState("");
  const [wardrobeMode, setWardrobeMode] = useState<"keep" | "replace">("keep");
  const [wardrobeRaw, setWardrobeRaw] = useState("");
  const [loraQuery, setLoraQuery] = useState("");
  const [catalog, setCatalog] = useState<ModelCatalogItem[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    setTitle(t("studio.swappedName", { name: collection.title }));
    setCharacterLora(currentCharacterLora && currentCharacterLora !== "None" ? currentCharacterLora : "");
    setCharacterStrength(String(currentCharacterStrength));
    setTriggersRaw(collection.shared.triggers.map((t) => t.raw).join(", "));
    setCharacterRaw(collection.shared.character.map((t) => t.raw).join(", "));
    setWardrobeMode("keep");
    setWardrobeRaw(collection.shared.wardrobe.map((t) => t.raw).join(", "));
    setLoraQuery("");

    let cancelled = false;
    void studioApi
      .listModels("lora")
      .then((res) => {
        if (!cancelled) {
          setCatalog(res.items);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCatalog([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [collection, currentCharacterLora, currentCharacterStrength, open, t]);

  const loraOptions = useMemo<LoraOption[]>(() => {
    const map = new Map<string, LoraOption>();
    for (const item of catalog) {
      map.set(item.relativePath, {
        value: item.relativePath,
        label: item.name,
        triggerWords: item.triggerWords,
      });
    }
    const charLoraCtrl = findCharacterLoraControl(controls);
    for (const opt of charLoraCtrl?.options ?? []) {
      if (!opt || opt === "None" || map.has(opt)) {
        continue;
      }
      map.set(opt, {
        value: opt,
        label: shortModelName(opt) || opt,
        triggerWords: [],
      });
    }
    return [...map.values()];
  }, [catalog, controls]);

  const filteredLoras = useMemo(() => {
    const q = loraQuery.trim().toLowerCase();
    if (!q) {
      return loraOptions;
    }
    return loraOptions.filter((opt) =>
      `${opt.label} ${opt.value} ${opt.triggerWords.join(" ")}`.toLowerCase().includes(q),
    );
  }, [loraOptions, loraQuery]);

  const selectedLoraOption = useMemo(
    () => loraOptions.find((opt) => opt.value === characterLora) ?? null,
    [characterLora, loraOptions],
  );

  const activeTriggerKeys = useMemo(() => {
    const set = new Set<string>();
    for (const piece of splitRawPrompt(triggersRaw)) {
      const key = normalizeTokenKey(piece);
      if (key) {
        set.add(key);
      }
    }
    return set;
  }, [triggersRaw]);

  const toggleTriggerWord = (word: string) => {
    const targetKey = normalizeTokenKey(word);
    if (!targetKey) {
      return;
    }
    const pieces = splitRawPrompt(triggersRaw);
    if (activeTriggerKeys.has(targetKey)) {
      setTriggersRaw(pieces.filter((p) => normalizeTokenKey(p) !== targetKey).join(", "));
    } else {
      setTriggersRaw([...pieces, word].join(", "));
    }
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      const parsedStrength = Number(characterStrength);
      await onConfirm({
        title: title.trim() || t("studio.swappedName", { name: collection.title }),
        characterLora,
        characterStrength: Number.isFinite(parsedStrength) ? parsedStrength : undefined,
        triggersRaw,
        characterRaw,
        wardrobeMode,
        wardrobeRaw: wardrobeMode === "replace" ? wardrobeRaw : undefined,
      });
      onOpenChange(false);
    } catch (err) {
      onNotify(errorMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const textareaCls =
    "w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-muted)] focus:border-[var(--focus-ring)] focus:outline-none resize-y";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl max-h-[88vh] flex flex-col gap-3.5 overflow-hidden">
        <div className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--geist-blue)]" />
            {t("studio.swapCollectionAction")}
          </DialogTitle>
          <DialogDescription>
            {t("studio.swapDescription")}
          </DialogDescription>
        </div>

        <div className="flex-1 overflow-y-auto space-y-3.5 pr-1">
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_110px] gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.newCollectionName")}</label>
              <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("studio.enterCollectionName")} />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.characterLoraWeight")}</label>
              <Input
                type="number"
                step={0.05}
                min={-2}
                max={2}
                value={characterStrength}
                onChange={(e) => setCharacterStrength(e.target.value)}
                className="tabular-mono"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-[var(--fg-secondary)]">{t("studio.characterLora")}</span>
              <span className="truncate max-w-[65%] font-mono text-[10px] text-[var(--fg-muted)]">
                {characterLora ? shortModelName(characterLora) : t("studio.none")}
              </span>
            </div>
            <SearchInput value={loraQuery} onValueChange={setLoraQuery} placeholder={t("studio.searchCharacterLora")} />
            <div className="max-h-36 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]/50 p-1 space-y-0.5">
              <button
                type="button"
                onClick={() => setCharacterLora("")}
                className={cn(
                  "flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs cursor-pointer transition-colors",
                  !characterLora
                    ? "bg-[var(--sidebar-active)] text-[var(--geist-blue)] font-medium"
                    : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)]",
                )}
              >
                <span>{t("studio.noCharacterLora")}</span>
                {!characterLora ? <Check className="h-3.5 w-3.5 shrink-0" /> : null}
              </button>
              {filteredLoras.slice(0, 60).map((opt) => {
                const active = characterLora === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setCharacterLora(opt.value)}
                    className={cn(
                      "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs cursor-pointer transition-colors",
                      active
                        ? "bg-[var(--sidebar-active)] text-[var(--geist-blue)] font-medium"
                        : "text-[var(--fg-primary)] hover:bg-[var(--bg-elevated)]",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{opt.label}</div>
                      <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">{opt.value}</div>
                    </div>
                    {active ? <Check className="h-3.5 w-3.5 shrink-0" /> : null}
                  </button>
                );
              })}
            </div>

            {selectedLoraOption && selectedLoraOption.triggerWords.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <span className="text-[10px] text-[var(--fg-muted)]">{t("studio.associatedTriggers")}</span>
                {selectedLoraOption.triggerWords.map((word) => {
                  const included = activeTriggerKeys.has(normalizeTokenKey(word));
                  return (
                    <button
                      key={word}
                      type="button"
                      onClick={() => toggleTriggerWord(word)}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] cursor-pointer transition-colors",
                        included
                          ? "border-[var(--geist-blue)]/50 bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)]",
                      )}
                    >
                      <Sparkles className="h-2.5 w-2.5" />
                      {word}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.triggerWords")}</label>
              {triggersRaw.trim() ? (
                <button
                  type="button"
                  onClick={() => setTriggersRaw("")}
                  className="text-[10px] text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                >
                  {t("studio.clear")}
                </button>
              ) : null}
            </div>
            <textarea
              rows={2}
              value={triggersRaw}
              onChange={(e) => setTriggersRaw(e.target.value)}
              placeholder={t("studio.commaSeparatedTriggers")}
              className={textareaCls}
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.characterTraits")}</label>
              {characterRaw.trim() ? (
                <button
                  type="button"
                  onClick={() => setCharacterRaw("")}
                  className="text-[10px] text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                >
                  {t("studio.clear")}
                </button>
              ) : null}
            </div>
            <textarea
              rows={3}
              value={characterRaw}
              onChange={(e) => setCharacterRaw(e.target.value)}
              placeholder={t("studio.characterTraitsInput")}
              className={textareaCls}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-[var(--fg-secondary)]">{t("studio.defaultWardrobe")}</label>
              <SegmentedControl
                size="sm"
                value={wardrobeMode}
                onValueChange={setWardrobeMode}
                options={[
                  { value: "keep", label: t("studio.keepCurrentCollection") },
                  { value: "replace", label: t("studio.clearOrReplace") },
                ]}
              />
            </div>
            {wardrobeMode === "replace" ? (
              <div className="space-y-1">
                <div className="flex justify-end">
                  {wardrobeRaw.trim() ? (
                    <button
                      type="button"
                      onClick={() => setWardrobeRaw("")}
                      className="text-[10px] text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                    >
                      {t("studio.clear")}
                    </button>
                  ) : null}
                </div>
                <textarea
                  rows={2}
                  value={wardrobeRaw}
                  onChange={(e) => setWardrobeRaw(e.target.value)}
                  placeholder={t("studio.replaceDefaultWardrobe")}
                  className={textareaCls}
                />
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] pt-3 shrink-0">
          <span className="text-[11px] text-[var(--fg-muted)]">
            {t("studio.swapKeepsPrefix")} {collection.scenes.length} {t("studio.swapKeepsSuffix")}
          </span>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
              {t("studio.cancel")}
            </Button>
            <Button size="sm" variant="primary" shape="pill" onClick={() => void handleSubmit()} disabled={submitting}>
              {submitting ? t("studio.creating") : t("studio.createSwappedCollection")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
