import { useState } from "react";
import type { ModelSpec } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui";
import { isVPredModelName, type LoraPredictionKind, type LoraPresetKind } from "./loraTypes";

export interface LoraCreateProjectFormInput {
  readonly name: string;
  readonly preset: LoraPresetKind;
  readonly baseModel: string;
  readonly predictionType: LoraPredictionKind;
  readonly triggerWord: string;
}

export interface LoraCreateProjectDialogProps {
  readonly open: boolean;
  readonly baseModels: readonly ModelSpec[];
  readonly busy: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreateProject: (input: LoraCreateProjectFormInput) => Promise<void>;
}

export function LoraCreateProjectDialog({
  open,
  baseModels,
  busy,
  onOpenChange,
  onCreateProject,
}: LoraCreateProjectDialogProps) {
  const { t } = useI18n();
  const [createForm, setCreateForm] = useState<LoraCreateProjectFormInput>({
    name: "",
    preset: "locon",
    baseModel: "NoobAI-XL-vpred-v1.0.safetensors",
    predictionType: "vpred",
    triggerWord: "",
  });

  const handleSubmitCreate = async () => {
    const trimmed = createForm.name.trim();
    if (!trimmed) return;
    await onCreateProject({
      ...createForm,
      name: trimmed,
      baseModel: createForm.baseModel.trim() || "NoobAI-XL-vpred-v1.0.safetensors",
      triggerWord: createForm.triggerWord.trim(),
    });
    setCreateForm((prev) => ({ ...prev, name: "", triggerWord: "" }));
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("lora.create.title")}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-xs">
          <div className="space-y-1">
            <span className="block text-[var(--fg-secondary)]">{t("lora.create.name")}</span>
            <Input
              value={createForm.name}
              onChange={(e) => {
                const name = e.currentTarget.value;
                setCreateForm((prev) => ({ ...prev, name }));
              }}
              placeholder={t("lora.create.namePlaceholder")}
              aria-label={t("lora.create.name")}
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <span className="block text-[var(--fg-secondary)]">{t("lora.create.preset")}</span>
              <SegmentedControl<LoraPresetKind>
                size="sm"
                value={createForm.preset}
                onValueChange={(preset) => setCreateForm((prev) => ({ ...prev, preset }))}
                aria-label={t("lora.create.preset")}
                options={[
                  { value: "locon", label: t("lora.create.presetLocon") },
                  { value: "lora", label: t("lora.create.presetLora") },
                ]}
              />
            </div>

            <div className="space-y-1">
              <span className="block text-[var(--fg-secondary)]">{t("lora.create.predType")}</span>
              <SegmentedControl<LoraPredictionKind>
                size="sm"
                value={createForm.predictionType}
                onValueChange={(predictionType) =>
                  setCreateForm((prev) => ({ ...prev, predictionType }))
                }
                aria-label={t("lora.create.predType")}
                options={[
                  { value: "vpred", label: t("lora.create.predVpred") },
                  { value: "eps", label: t("lora.create.predEps") },
                ]}
              />
            </div>
          </div>

          <div className="space-y-1">
            <span className="block text-[var(--fg-secondary)]">{t("lora.create.baseModel")}</span>
            {baseModels.length > 0 ? (
              <Select
                value={createForm.baseModel}
                onValueChange={(baseModel) =>
                  setCreateForm((prev) => ({
                    ...prev,
                    baseModel,
                    predictionType: isVPredModelName(baseModel) ? "vpred" : "eps",
                  }))
                }
              >
                <SelectTrigger aria-label={t("lora.create.baseModel")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {baseModels.map((bm) => (
                    <SelectItem key={bm.saveAs} value={bm.saveAs}>
                      {bm.saveAs}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input
                value={createForm.baseModel}
                onChange={(e) => {
                  const baseModel = e.currentTarget.value;
                  setCreateForm((prev) => ({
                    ...prev,
                    baseModel,
                    predictionType: isVPredModelName(baseModel) ? "vpred" : "eps",
                  }));
                }}
                aria-label={t("lora.create.baseModel")}
              />
            )}
          </div>

          <div className="space-y-1">
            <span className="block text-[var(--fg-secondary)]">{t("lora.create.trigger")}</span>
            <Input
              value={createForm.triggerWord}
              onChange={(e) => {
                const triggerWord = e.currentTarget.value;
                setCreateForm((prev) => ({ ...prev, triggerWord }));
              }}
              placeholder={t("lora.create.triggerPlaceholder")}
              aria-label={t("lora.create.trigger")}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            disabled={busy || !createForm.name.trim()}
            onClick={() => void handleSubmitCreate()}
          >
            {t("lora.create.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
