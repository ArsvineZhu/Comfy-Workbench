import { useMemo, useState } from "react";
import { Check, Users } from "lucide-react";
import type { ControlField, PromptCollection } from "@comfy-workbench/protocol";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  SearchInput,
  SegmentedControl,
  cn,
} from "../../../ui";
import { buildSwappedCharacterCollection } from "../model/studioDocument";
import { formatWorkbenchErrorMessage, shortModelLabel, useStudioText } from "../model/studioText";
import { findWorkflowControl } from "../model/workflowBindings";

interface SwapCharacterFormDraft {
  readonly draftKey: string;
  readonly title: string;
  readonly characterLora: string;
  readonly characterStrength: string;
  readonly triggersRaw: string;
  readonly characterRaw: string;
  readonly wardrobeMode: "keep" | "replace";
  readonly wardrobeRaw: string;
  readonly loraQuery: string;
}

function createInitialSwapDraft(
  draftKey: string,
  collection: PromptCollection,
  defaultTitle: string,
): SwapCharacterFormDraft {
  const currentLora = collection.modelBinding.characterLora?.name ?? "";
  const currentStrength = collection.modelBinding.characterLora?.strength ?? 1.0;
  return {
    draftKey,
    title: defaultTitle,
    characterLora: currentLora && currentLora !== "None" ? currentLora : "",
    characterStrength: String(currentStrength),
    triggersRaw: collection.shared.triggers.map((tok) => tok.raw).join(", "),
    characterRaw: collection.shared.character.map((tok) => tok.raw).join(", "),
    wardrobeMode: "keep",
    wardrobeRaw: collection.shared.wardrobe.map((tok) => tok.raw).join(", "),
    loraQuery: "",
  };
}

export interface SwapCharacterModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly collection: PromptCollection;
  readonly controls: readonly ControlField[];
  readonly loraChoices: readonly string[];
  readonly onConfirm: (swapped: PromptCollection) => Promise<void>;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function SwapCharacterModal({
  open,
  onOpenChange,
  collection,
  controls,
  loraChoices,
  onConfirm,
  onNotify,
}: SwapCharacterModalProps): React.JSX.Element {
  const { t } = useStudioText();
  const draftKey = `${collection.id}:${collection.title}:${open ? "open" : "closed"}`;
  const defaultTitle = t("studio.swappedName", { name: collection.title });

  const [editedDraft, setEditedDraft] = useState<SwapCharacterFormDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const draft =
    editedDraft?.draftKey === draftKey
      ? editedDraft
      : createInitialSwapDraft(draftKey, collection, defaultTitle);

  const patchDraft = (patch: Partial<Omit<SwapCharacterFormDraft, "draftKey">>) => {
    setEditedDraft({ ...draft, ...patch });
  };

  const allLoras = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ value: string; label: string }> = [];
    const push = (val: string) => {
      const clean = val.trim();
      if (!clean || clean === "None" || seen.has(clean)) return;
      seen.add(clean);
      list.push({ value: clean, label: shortModelLabel(clean) || clean });
    };
    for (const item of loraChoices) push(item);
    const charCtrl = findWorkflowControl(controls, "characterLora");
    for (const opt of charCtrl?.choices ?? []) push(opt);
    return list;
  }, [controls, loraChoices]);

  const filteredLoras = useMemo(() => {
    const q = draft.loraQuery.trim().toLowerCase();
    if (!q) return allLoras;
    return allLoras.filter(
      (opt) => opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q),
    );
  }, [allLoras, draft.loraQuery]);

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      const parsedStrength = Number(draft.characterStrength);
      const nextCollection = buildSwappedCharacterCollection(collection, controls, {
        title: draft.title.trim() || defaultTitle,
        characterLora: draft.characterLora,
        characterStrength: Number.isFinite(parsedStrength) ? parsedStrength : 1.0,
        triggersRaw: draft.triggersRaw,
        characterRaw: draft.characterRaw,
        wardrobeMode: draft.wardrobeMode,
        ...(draft.wardrobeMode === "replace" ? { wardrobeRaw: draft.wardrobeRaw } : {}),
      });
      await onConfirm(nextCollection);
      setEditedDraft(null);
      onOpenChange(false);
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setEditedDraft(null);
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="studio-swap-dialog">
        <div className="shrink-0">
          <DialogTitle className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--geist-blue)]" />
            <span>{t("studio.swapCollectionAction")}</span>
          </DialogTitle>
          <DialogDescription>{t("studio.swapDescription")}</DialogDescription>
        </div>

        <div className="studio-swap-dialog__body">
          <div className="studio-swap-dialog__name-grid">
            <div className="studio-form-field">
              <label htmlFor="swap-col-name">{t("studio.newCollectionName")}</label>
              <Input
                id="swap-col-name"
                value={draft.title}
                onChange={(e) => patchDraft({ title: e.target.value })}
                placeholder={t("studio.enterCollectionName")}
              />
            </div>
            <div className="studio-form-field">
              <label htmlFor="swap-lora-weight">{t("studio.characterLoraWeight")}</label>
              <Input
                id="swap-lora-weight"
                type="number"
                step={0.05}
                min={-2}
                max={2}
                value={draft.characterStrength}
                onChange={(e) => patchDraft({ characterStrength: e.target.value })}
                className="font-mono"
              />
            </div>
          </div>

          <div className="studio-form-field">
            <div className="studio-form-field__head">
              <span>{t("studio.characterLora")}</span>
              <span className="max-w-[65%] truncate font-mono text-[10px] text-[var(--fg-muted)]">
                {draft.characterLora ? shortModelLabel(draft.characterLora) : t("studio.none")}
              </span>
            </div>
            <SearchInput
              value={draft.loraQuery}
              onValueChange={(loraQuery) => patchDraft({ loraQuery })}
              placeholder={t("studio.searchCharacterLora")}
            />
            <div className="studio-swap-lora-list">
              <button
                type="button"
                onClick={() => patchDraft({ characterLora: "" })}
                className={cn(
                  "studio-swap-lora-item",
                  !draft.characterLora && "studio-swap-lora-item--active",
                )}
              >
                <span>{t("studio.noCharacterLora")}</span>
                {!draft.characterLora ? <Check className="h-3.5 w-3.5 shrink-0" /> : null}
              </button>
              {filteredLoras.slice(0, 60).map((opt) => {
                const active = draft.characterLora === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => patchDraft({ characterLora: opt.value })}
                    className={cn(
                      "studio-swap-lora-item",
                      active && "studio-swap-lora-item--active",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate">{opt.label}</div>
                      <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]">
                        {opt.value}
                      </div>
                    </div>
                    {active ? <Check className="h-3.5 w-3.5 shrink-0" /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="studio-form-field">
            <div className="studio-form-field__head">
              <label htmlFor="swap-triggers">{t("studio.triggerWords")}</label>
              {draft.triggersRaw.trim() ? (
                <button
                  type="button"
                  onClick={() => patchDraft({ triggersRaw: "" })}
                  className="studio-link-btn"
                >
                  {t("studio.clear")}
                </button>
              ) : null}
            </div>
            <textarea
              id="swap-triggers"
              rows={2}
              value={draft.triggersRaw}
              onChange={(e) => patchDraft({ triggersRaw: e.target.value })}
              placeholder={t("studio.commaSeparatedTriggers")}
              className="studio-textarea font-mono"
            />
          </div>

          <div className="studio-form-field">
            <div className="studio-form-field__head">
              <label htmlFor="swap-traits">{t("studio.characterTraits")}</label>
              {draft.characterRaw.trim() ? (
                <button
                  type="button"
                  onClick={() => patchDraft({ characterRaw: "" })}
                  className="studio-link-btn"
                >
                  {t("studio.clear")}
                </button>
              ) : null}
            </div>
            <textarea
              id="swap-traits"
              rows={3}
              value={draft.characterRaw}
              onChange={(e) => patchDraft({ characterRaw: e.target.value })}
              placeholder={t("studio.characterTraitsInput")}
              className="studio-textarea font-mono"
            />
          </div>

          <div className="studio-form-field">
            <div className="studio-form-field__head">
              <span>{t("studio.defaultWardrobe")}</span>
              <SegmentedControl
                size="sm"
                value={draft.wardrobeMode}
                onValueChange={(wardrobeMode) => patchDraft({ wardrobeMode })}
                options={[
                  { value: "keep", label: t("studio.keepCurrentCollection") },
                  { value: "replace", label: t("studio.clearOrReplace") },
                ]}
              />
            </div>
            {draft.wardrobeMode === "replace" ? (
              <textarea
                rows={2}
                value={draft.wardrobeRaw}
                onChange={(e) => patchDraft({ wardrobeRaw: e.target.value })}
                placeholder={t("studio.replaceDefaultWardrobe")}
                className="studio-textarea font-mono"
              />
            ) : null}
          </div>
        </div>

        <div className="studio-swap-dialog__footer">
          <span className="text-[11px] text-[var(--fg-muted)]">
            {t("studio.swapKeepsPrefix")} {collection.scenes.length} {t("studio.swapKeepsSuffix")}
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              {t("studio.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              shape="pill"
              disabled={submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting ? t("studio.creating") : t("studio.createSwappedCollection")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
