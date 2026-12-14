import { useEffect, useState } from "react";
import type {
  LoraCreateProjectInput,
  LoraProjectDetail,
  LoraUpdateConfigInput,
  ModelSpec,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { Plus, Save, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Disclosure, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui";
import { type LoraPredictionKind, type LoraPresetKind, defaultProjectConfig, isVPredModelName, resolveVPredFlags, splitCaptionTags, tx } from "./loraTypes";

interface LoraProjectHeaderProps {
  readonly detail: LoraProjectDetail | undefined;
  readonly baseModels: readonly ModelSpec[];
  readonly plan: TrainingPlanView | null;
  readonly createOpen: boolean;
  readonly busy: boolean;
  readonly onCreateOpenChange: (open: boolean) => void;
  readonly onCreateProject: (input: LoraCreateProjectInput) => Promise<void>;
  readonly onUpdateConfig: (input: LoraUpdateConfigInput) => Promise<void>;
  readonly onDeleteProject: (projectName: string) => Promise<void>;
}

export function LoraProjectHeader({
  detail,
  baseModels,
  plan,
  createOpen,
  busy,
  onCreateOpenChange,
  onCreateProject,
  onUpdateConfig,
  onDeleteProject,
}: LoraProjectHeaderProps): React.JSX.Element {
  const { locale, t } = useI18n();

  const fallbackModel = baseModels[0]?.saveAs ?? "NoobAI-XL-vpred-v1.0.safetensors";
  const [newName, setNewName] = useState("");
  const [newPreset, setNewPreset] = useState<LoraPresetKind>("locon");
  const [newBaseModel, setNewBaseModel] = useState(fallbackModel);
  const [newPredType, setNewPredType] = useState<LoraPredictionKind>(
    isVPredModelName(fallbackModel) ? "vpred" : "eps",
  );
  const [newTrigger, setNewTrigger] = useState("");
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const summary = detail?.summary;
  const config = detail?.config;

  const [presetDraft, setPresetDraft] = useState<LoraPresetKind>("locon");
  const [baseModelDraft, setBaseModelDraft] = useState("");
  const [predDraft, setPredDraft] = useState<LoraPredictionKind>("eps");
  const [triggerDraft, setTriggerDraft] = useState("");
  const [targetStepsDraft, setTargetStepsDraft] = useState("1800");
  const [batchDraft, setBatchDraft] = useState("4");
  const [dimDraft, setDimDraft] = useState("32");
  const [alphaDraft, setAlphaDraft] = useState("16");
  const [convDimDraft, setConvDimDraft] = useState("16");
  const [convAlphaDraft, setConvAlphaDraft] = useState("8");
  const [unetLrDraft, setUnetLrDraft] = useState("0.0002");
  const [blacklistDraft, setBlacklistDraft] = useState("");
  const [keepTagsDraft, setKeepTagsDraft] = useState("");

  useEffect(() => {
    if (!summary || !config) return;
    setPresetDraft(summary.preset === "lora" ? "lora" : "locon");
    setBaseModelDraft(summary.baseModel);
    setPredDraft(summary.predictionType === "vpred" ? "vpred" : "eps");
    setTriggerDraft(summary.triggerWord);
    setTargetStepsDraft(String(config.targetSteps));
    setBatchDraft(String(config.effectiveBatch));
    setDimDraft(String(config.networkDim ?? 32));
    setAlphaDraft(String(config.networkAlpha ?? 16));
    setConvDimDraft(String(config.convDim ?? 16));
    setConvAlphaDraft(String(config.convAlpha ?? 8));
    setUnetLrDraft(String(config.unetLr ?? (summary.preset === "locon" ? 0.0002 : 0.0001)));
    setBlacklistDraft((config.extraBlacklist ?? []).join(", "));
    setKeepTagsDraft((config.keepTags ?? []).join(", "));
  }, [config, summary]);

  const vpredFlags = resolveVPredFlags(predDraft, plan);

  const handleSaveConfig = async () => {
    if (!summary || !config) return;
    await onUpdateConfig({
      projectName: summary.name,
      preset: presetDraft,
      baseModel: baseModelDraft,
      predictionType: predDraft,
      triggerWord: triggerDraft.trim(),
      config: {
        ...config,
        targetSteps: Math.max(100, Number.parseInt(targetStepsDraft, 10) || 1800),
        effectiveBatch: Math.max(1, Number.parseInt(batchDraft, 10) || 4),
        networkDim: Math.max(4, Number.parseInt(dimDraft, 10) || 32),
        networkAlpha: Math.max(1, Number.parseInt(alphaDraft, 10) || 16),
        ...(presetDraft === "locon"
          ? {
              convDim: Math.max(1, Number.parseInt(convDimDraft, 10) || 16),
              convAlpha: Math.max(1, Number.parseInt(convAlphaDraft, 10) || 8),
            }
          : {}),
        unetLr: Number.parseFloat(unetLrDraft) || 0.0001,
        extraBlacklist: splitCaptionTags(blacklistDraft),
        keepTags: splitCaptionTags(keepTagsDraft),
      },
    });
  };

  const handleCreateSubmit = async () => {
    if (!newName.trim()) return;
    await onCreateProject({
      name: newName.trim(),
      preset: newPreset,
      baseModel: newBaseModel,
      predictionType: newPredType,
      triggerWord: newTrigger.trim(),
      config: defaultProjectConfig(newPreset),
    });
    setNewName("");
    setNewTrigger("");
    onCreateOpenChange(false);
  };

  const modelChoices =
    baseModels.length > 0
      ? baseModels.map((m) => m.saveAs)
      : [
          "NoobAI-XL-vpred-v1.0.safetensors",
          "waiIllustriousSDXL_v170.safetensors",
          "NoobAI-XL-eps-v1.1.safetensors",
        ];

  return (
    <>
      {summary && config ? (
        <Card className="p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-[var(--fg-secondary)]" />
              <strong className="text-xs">{summary.name}</strong>
              <Badge variant="blue">{presetDraft.toUpperCase()}</Badge>
              <Badge variant={predDraft === "vpred" ? "amber" : "outline"}>
                {predDraft === "vpred" ? "V-Pred" : "EPS"}
              </Badge>
              {summary.triggerWord ? (
                <Badge variant="green">trigger: {summary.triggerWord}</Badge>
              ) : null}
              <span className="font-mono text-[11px] text-[var(--fg-muted)]">
                {summary.baseModel}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onCreateOpenChange(true)}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("lora.newProject")}</span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={`Delete project ${summary.name}`}
                onClick={() => setConfirmDeleteOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5 text-[var(--geist-red)]" />
              </Button>
            </div>
          </div>
          {vpredFlags.active ? (
            <div className="lora-vpred-strip" data-testid="noobai-vpred-indicators">
              <Sparkles className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <strong className="text-xs">NoobAI-XL V-Pred 1.0</strong>
              <Badge variant={vpredFlags.vParameterization ? "blue" : "outline"}>
                vParameterization: {vpredFlags.vParameterization ? "ON" : "OFF"}
              </Badge>
              <Badge variant={vpredFlags.zeroTerminalSnr ? "green" : "outline"}>
                zeroTerminalSnr: {vpredFlags.zeroTerminalSnr ? "ON" : "OFF"}
              </Badge>
              <Badge variant={vpredFlags.scaleVPredLossLikeNoisePred ? "amber" : "outline"}>
                scaleVPredLossLikeNoisePred: {vpredFlags.scaleVPredLossLikeNoisePred ? "ON" : "OFF"}
              </Badge>
            </div>
          ) : null}
          <Disclosure
            defaultOpen={false}
            title={tx(locale, "训练结构、网络容量与标签过滤配置", "Architecture, Network Capacity & Tag Filter Config")}
          >
            <div className="space-y-3 pt-1 text-xs">
              <div className="grid gap-2.5 sm:grid-cols-4">
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">{t("lora.config.structure")}</span>
                  <Select
                    value={presetDraft}
                    onValueChange={(v) => setPresetDraft(v as LoraPresetKind)}
                  >
                    <SelectTrigger aria-label={t("lora.config.structure")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="locon">LoCon (LyCORIS Conv)</SelectItem>
                      <SelectItem value="lora">Standard LoRA</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">{t("lora.config.predType")}</span>
                  <Select
                    value={predDraft}
                    onValueChange={(v) => setPredDraft(v as LoraPredictionKind)}
                  >
                    <SelectTrigger aria-label={t("lora.config.predType")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="eps">EPS (SDXL / WAI)</SelectItem>
                      <SelectItem value="vpred">V-Pred (NoobAI-XL V-Pred 1.0)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">{t("lora.config.baseModel")}</span>
                  <Select
                    value={baseModelDraft}
                    onValueChange={(val) => {
                      setBaseModelDraft(val);
                      setPredDraft(isVPredModelName(val) ? "vpred" : "eps");
                    }}
                  >
                    <SelectTrigger aria-label={t("lora.config.baseModel")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from(new Set([baseModelDraft, ...modelChoices]))
                        .filter(Boolean)
                        .map((m) => (
                          <SelectItem key={m} value={m}>
                            {m}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">Trigger Word</span>
                  <Input
                    value={triggerDraft}
                    onChange={(e) => setTriggerDraft(e.currentTarget.value)}
                    aria-label="Trigger word"
                  />
                </div>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-6">
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">{t("lora.config.targetSteps")}</span>
                  <Input
                    type="number"
                    value={targetStepsDraft}
                    onChange={(e) => setTargetStepsDraft(e.currentTarget.value)}
                    aria-label="Target steps"
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">Effective Batch</span>
                  <Input
                    type="number"
                    value={batchDraft}
                    onChange={(e) => setBatchDraft(e.currentTarget.value)}
                    aria-label="Effective batch"
                    className="font-mono"
                  />
                </div>
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">Dim / Alpha</span>
                  <div className="flex gap-1">
                    <Input
                      type="number"
                      value={dimDraft}
                      onChange={(e) => setDimDraft(e.currentTarget.value)}
                      aria-label="Network dim"
                      className="font-mono"
                    />
                    <Input
                      type="number"
                      value={alphaDraft}
                      onChange={(e) => setAlphaDraft(e.currentTarget.value)}
                      aria-label="Network alpha"
                      className="font-mono"
                    />
                  </div>
                </div>
                {presetDraft === "locon" ? (
                  <div className="space-y-1">
                    <span className="text-[var(--fg-secondary)]">Conv Dim / Alpha</span>
                    <div className="flex gap-1">
                      <Input
                        type="number"
                        value={convDimDraft}
                        onChange={(e) => setConvDimDraft(e.currentTarget.value)}
                        aria-label="Conv dim"
                        className="font-mono"
                      />
                      <Input
                        type="number"
                        value={convAlphaDraft}
                        onChange={(e) => setConvAlphaDraft(e.currentTarget.value)}
                        aria-label="Conv alpha"
                        className="font-mono"
                      />
                    </div>
                  </div>
                ) : null}
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">{t("lora.capacity.unetLr")}</span>
                  <Input
                    value={unetLrDraft}
                    onChange={(e) => setUnetLrDraft(e.currentTarget.value)}
                    aria-label="UNet learning rate"
                    className="font-mono"
                  />
                </div>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">
                    {tx(locale, "额外黑名单标签 (自动剔除)", "Extra Blacklist Tags")}
                  </span>
                  <Input
                    value={blacklistDraft}
                    onChange={(e) => setBlacklistDraft(e.currentTarget.value)}
                    placeholder="watermark, username, text"
                    aria-label="Extra blacklist tags"
                  />
                </div>
                <div className="space-y-1">
                  <span className="text-[var(--fg-secondary)]">
                    {tx(locale, "前置锁定标签 (Keep Tags)", "Pinned Keep Tags")}
                  </span>
                  <Input
                    value={keepTagsDraft}
                    onChange={(e) => setKeepTagsDraft(e.currentTarget.value)}
                    placeholder="1girl, solo"
                    aria-label="Keep tags"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void handleSaveConfig()}
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{t("lora.capacity.save")}</span>
                </Button>
              </div>
            </div>
          </Disclosure>
        </Card>
      ) : null}
      <Dialog open={createOpen} onOpenChange={onCreateOpenChange}>
        <DialogContent className="max-w-md space-y-3">
          <DialogHeader>
            <DialogTitle>{t("lora.create.title")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2.5 text-xs">
            <div className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("lora.create.name")}</span>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.currentTarget.value)}
                placeholder="style_noobai_locon"
                aria-label={t("lora.create.name")}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("lora.create.preset")}</span>
                <Select
                  value={newPreset}
                  onValueChange={(v) => setNewPreset(v as LoraPresetKind)}
                >
                  <SelectTrigger aria-label="New project preset">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="locon">LoCon</SelectItem>
                    <SelectItem value="lora">LoRA</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <span className="text-[var(--fg-secondary)]">{t("lora.config.predType")}</span>
                <Select
                  value={newPredType}
                  onValueChange={(v) => setNewPredType(v as LoraPredictionKind)}
                >
                  <SelectTrigger aria-label="New project prediction type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="eps">EPS</SelectItem>
                    <SelectItem value="vpred">V-Pred (NoobAI-XL V-Pred 1.0)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("lora.config.baseModel")}</span>
              <Select
                value={newBaseModel}
                onValueChange={(val) => {
                  setNewBaseModel(val);
                  setNewPredType(isVPredModelName(val) ? "vpred" : "eps");
                }}
              >
                <SelectTrigger aria-label="New project base model">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {modelChoices.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">Trigger Word</span>
              <Input
                value={newTrigger}
                onChange={(e) => setNewTrigger(e.currentTarget.value)}
                placeholder="arsvine_style"
                aria-label="New project trigger word"
              />
            </div>
          </div>
          <DialogFooter className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => onCreateOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !newName.trim()}
              onClick={() => void handleCreateSubmit()}
            >
              {t("lora.newProject")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={tx(locale, "删除 LoRA 训练工程", "Delete LoRA Project")}
        description={tx(
          locale,
          `确认永久删除训练工程 "${summary?.name ?? ""}" 及其样本映射记录？（底层素材库图像不会被删除）`,
          `Delete LoRA project "${summary?.name ?? ""}" and its dataset item bindings?`,
        )}
        confirmLabel={t("common.delete")}
        busy={busy}
        onConfirm={() => {
          if (summary) {
            void onDeleteProject(summary.name);
          }
        }}
      />
    </>
  );
}
