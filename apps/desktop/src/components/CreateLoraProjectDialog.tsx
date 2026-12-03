import { useEffect, useState } from "react";
import type { LoraBaseModelOption } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n";

interface CreateLoraProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  baseModels: LoraBaseModelOption[];
  onCreate: (payload: {
    name: string;
    preset: "lora" | "locon";
    triggerWord: string;
    baseModel: string;
    predictionType: "eps" | "v_prediction";
  }) => Promise<void>;
}

export function CreateLoraProjectDialog({
  open,
  onOpenChange,
  baseModels,
  onCreate,
}: CreateLoraProjectDialogProps) {
  const { t } = useI18n();
  const defaultModel = baseModels[0]?.filename ?? "waiIllustriousSDXL_v170.safetensors";
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<"lora" | "locon">("locon");
  const [baseModel, setBaseModel] = useState(defaultModel);
  const [predictionType, setPredictionType] = useState<"eps" | "v_prediction">("eps");
  const [triggerWord, setTriggerWord] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const first = baseModels[0];
    if (first && !baseModels.some((m) => m.filename === baseModel)) {
      setBaseModel(first.filename);
      setPredictionType(first.predictionType);
    }
  }, [baseModels, baseModel]);

  const handleModelChange = (filename: string) => {
    setBaseModel(filename);
    const matched = baseModels.find((m) => m.filename === filename);
    setPredictionType(matched ? matched.predictionType : filename.toLowerCase().includes("vpred") ? "v_prediction" : "eps");
  };

  const handleSubmit = async () => {
    if (!name.trim()) {
      return;
    }
    setSubmitting(true);
    try {
      await onCreate({
        name: name.trim(),
        preset,
        triggerWord: triggerWord.trim(),
        baseModel,
        predictionType,
      });
      setName("");
      setTriggerWord("");
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm space-y-3">
        <DialogTitle>{t("lora.create.title")}</DialogTitle>
        <div className="space-y-2.5 text-xs">
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">{t("lora.create.name")}</label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("lora.create.namePlaceholder")} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">{t("lora.create.preset")}</label>
              <Select value={preset} onValueChange={(v) => setPreset(v as "lora" | "locon")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="locon">{t("lora.create.presetLocon")}</SelectItem>
                  <SelectItem value="lora">{t("lora.create.presetLora")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <label className="text-[11px] text-[var(--fg-secondary)]">{t("lora.create.predType")}</label>
              <Select value={predictionType} onValueChange={(v) => setPredictionType(v as "eps" | "v_prediction")}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="eps">{t("lora.create.predEps")}</SelectItem>
                  <SelectItem value="v_prediction">{t("lora.create.predVpred")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">{t("lora.create.baseModel")}</label>
            <Select value={baseModel} onValueChange={handleModelChange}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {baseModels.map((m) => (
                  <SelectItem key={m.id} value={m.filename}>
                    {m.filename}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">{t("lora.create.trigger")}</label>
            <Input
              value={triggerWord}
              onChange={(e) => setTriggerWord(e.target.value)}
              placeholder={t("lora.create.triggerPlaceholder")}
            />
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={submitting || !name.trim()} onClick={() => void handleSubmit()}>
            {t("lora.create.submit")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
