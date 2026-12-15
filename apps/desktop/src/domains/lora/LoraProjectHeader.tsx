import { useState } from "react";
import {
  ChevronRight,
  Filter,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import type {
  LoraProjectConfig,
  LoraProjectDetail,
  ModelSpec,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  ConfirmDialog,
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
import {
  computeGroupBalance,
  defaultProjectConfig,
  isVPredModelName,
  resolveVPredFlags,
  splitCaptionTags,
  type LoraPredictionKind,
  type LoraPresetKind,
} from "./loraTypes";

export interface LoraProjectHeaderProps {
  readonly detail: LoraProjectDetail | null;
  readonly baseModels: readonly ModelSpec[];
  readonly latestPlan: TrainingPlanView | null;
  readonly createOpen: boolean;
  readonly deleteOpen: boolean;
  readonly busy: boolean;
  readonly onCreateOpenChange: (open: boolean) => void;
  readonly onDeleteOpenChange: (open: boolean) => void;
  readonly onCreateProject: (input: {
    name: string;
    preset: LoraPresetKind;
    baseModel: string;
    predictionType: LoraPredictionKind;
    triggerWord: string;
  }) => Promise<void>;
  readonly onUpdateConfig: (
    config: LoraProjectConfig,
    triggerWord?: string,
    baseModel?: string,
    predictionType?: string,
  ) => Promise<void>;
  readonly onDeleteProject: (name: string) => Promise<void>;
}

const LR_PRESETS = [
  { label: "1e-4", value: "0.0001", num: 0.0001 },
  { label: "2e-4", value: "0.0002", num: 0.0002 },
] as const;

export function LoraProjectHeader({
  detail,
  baseModels,
  latestPlan,
  createOpen,
  deleteOpen,
  busy,
  onCreateOpenChange,
  onDeleteOpenChange,
  onCreateProject,
  onUpdateConfig,
  onDeleteProject,
}: LoraProjectHeaderProps) {
  const { t } = useI18n();
  const [capacityOpen, setCapacityOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [createForm, setCreateForm] = useState<{
    name: string;
    preset: LoraPresetKind;
    baseModel: string;
    predictionType: LoraPredictionKind;
    triggerWord: string;
  }>({
    name: "",
    preset: "locon",
    baseModel: "NoobAI-XL-vpred-v1.0.safetensors",
    predictionType: "vpred",
    triggerWord: "",
  });

  const activePreset: LoraPresetKind = detail?.summary.preset === "lora" ? "lora" : "locon";
  const fallback = defaultProjectConfig(activePreset);

  const [cfgOverrides, setCfgOverrides] = useState<{
    triggerWord?: string;
    targetSteps?: string;
    effectiveBatch?: string;
    networkDim?: string;
    networkAlpha?: string;
    convDim?: string;
    convAlpha?: string;
    unetLr?: string;
    blacklistText?: string;
    keepTagsText?: string;
  }>({});

  const cfgDraft = {
    triggerWord: cfgOverrides.triggerWord ?? detail?.summary.triggerWord ?? "",
    targetSteps:
      cfgOverrides.targetSteps ??
      String(detail?.config.targetSteps ?? fallback.targetSteps ?? 1800),
    effectiveBatch:
      cfgOverrides.effectiveBatch ??
      String(detail?.config.effectiveBatch ?? fallback.effectiveBatch ?? 4),
    networkDim:
      cfgOverrides.networkDim ?? String(detail?.config.networkDim ?? fallback.networkDim ?? 32),
    networkAlpha:
      cfgOverrides.networkAlpha ??
      String(detail?.config.networkAlpha ?? fallback.networkAlpha ?? 16),
    convDim: cfgOverrides.convDim ?? String(detail?.config.convDim ?? fallback.convDim ?? 16),
    convAlpha:
      cfgOverrides.convAlpha ?? String(detail?.config.convAlpha ?? fallback.convAlpha ?? 8),
    unetLr: cfgOverrides.unetLr ?? String(detail?.config.unetLr ?? fallback.unetLr ?? 0.0002),
    blacklistText: cfgOverrides.blacklistText ?? (detail?.config.extraBlacklist ?? []).join(", "),
    keepTagsText: cfgOverrides.keepTagsText ?? (detail?.config.keepTags ?? []).join(", "),
  };

  const vpredFlags = detail ? resolveVPredFlags(detail.summary.predictionType, latestPlan) : null;
  const targetStepsNum = Math.max(100, Number.parseInt(cfgDraft.targetSteps, 10) || 1800);
  const balanceSegments = detail ? computeGroupBalance(detail.items, targetStepsNum) : [];

  const handleSaveConfig = async () => {
    if (!detail) return;
    const nextConfig: LoraProjectConfig = {
      ...detail.config,
      targetSteps: targetStepsNum,
      effectiveBatch: Math.max(1, Number.parseInt(cfgDraft.effectiveBatch, 10) || 4),
      networkDim: Math.max(4, Number.parseInt(cfgDraft.networkDim, 10) || 32),
      networkAlpha: Math.max(1, Number.parseInt(cfgDraft.networkAlpha, 10) || 16),
      ...(activePreset === "locon"
        ? {
            convDim: Math.max(1, Number.parseInt(cfgDraft.convDim, 10) || 16),
            convAlpha: Math.max(1, Number.parseInt(cfgDraft.convAlpha, 10) || 8),
          }
        : {}),
      unetLr: Math.max(1e-6, Number.parseFloat(cfgDraft.unetLr) || 0.0002),
      extraBlacklist: splitCaptionTags(cfgDraft.blacklistText),
      keepTags: splitCaptionTags(cfgDraft.keepTagsText),
    };
    await onUpdateConfig(nextConfig, cfgDraft.triggerWord.trim());
    setCfgOverrides({});
  };

  const handleResetCapacity = async () => {
    if (!detail) return;
    const def = defaultProjectConfig(activePreset);
    await onUpdateConfig(
      {
        ...detail.config,
        networkDim: def.networkDim,
        networkAlpha: def.networkAlpha,
        convDim: def.convDim,
        convAlpha: def.convAlpha,
        unetLr: def.unetLr,
      },
      cfgDraft.triggerWord.trim(),
    );
    setCfgOverrides({});
  };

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
    onCreateOpenChange(false);
  };

  const blacklistTags = splitCaptionTags(cfgDraft.blacklistText);
  const keepTags = splitCaptionTags(cfgDraft.keepTagsText);

  return (
    <div className="space-y-3">
      {detail && vpredFlags?.active ? (
        <div className="lora-vpred-strip" data-testid="noobai-vpred-indicators">
          <ShieldCheck className="h-4 w-4 text-[var(--geist-blue)]" />
          <span className="font-semibold">NoobAI-XL V-Pred 1.0</span>
          <Badge variant={vpredFlags.vParameterization ? "blue" : "outline"}>
            vParameterization: {vpredFlags.vParameterization ? "ON" : "OFF"}
          </Badge>
          <Badge variant={vpredFlags.zeroTerminalSnr ? "blue" : "outline"}>
            zeroTerminalSnr: {vpredFlags.zeroTerminalSnr ? "ON" : "OFF"}
          </Badge>
          <Badge variant={vpredFlags.scaleVPredLossLikeNoisePred ? "blue" : "outline"}>
            scaleVPredLossLikeNoisePred: {vpredFlags.scaleVPredLossLikeNoisePred ? "ON" : "OFF"}
          </Badge>
          <span className="ml-auto font-mono text-[11px] text-[var(--fg-secondary)]">
            {detail.summary.baseModel}
          </span>
        </div>
      ) : null}

      {detail ? (
        <div className="lora-balance-card">
          <div className="space-y-2.5 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{t("lora.balanceTitle")}</span>
                <Badge variant="outline">
                  {t("lora.config.targetSteps")}: {targetStepsNum}
                </Badge>
                {detail.summary.triggerWord ? (
                  <Badge variant="blue">{detail.summary.triggerWord}</Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant={filterOpen ? "secondary" : "outline"}
                  onClick={() => setFilterOpen((prev) => !prev)}
                >
                  <Filter className="h-3.5 w-3.5" />
                  <span>{t("lora.filter.title")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("common.delete")}
                  className="text-[var(--geist-red)]"
                  onClick={() => onDeleteOpenChange(true)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            {balanceSegments.length > 0 ? (
              <div className="space-y-1.5">
                <div className="lora-balance-bar">
                  {balanceSegments.map((seg) => (
                    <div
                      key={seg.folder}
                      className="lora-balance-bar__seg"
                      style={{ width: `${Math.max(4, seg.sharePct)}%`, backgroundColor: seg.color }}
                    />
                  ))}
                </div>
                <div className="flex flex-wrap gap-2 text-[11px]">
                  {balanceSegments.map((seg) => (
                    <span
                      key={seg.folder}
                      className="inline-flex items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5"
                    >
                      <span
                        className="inline-block h-2 w-2 rounded-full"
                        style={{ backgroundColor: seg.color }}
                      />
                      <span className="font-mono font-medium">{seg.folder}</span>
                      <span className="text-[var(--fg-muted)]">
                        {seg.activeCount} ·{" "}
                        {t("lora.balanceSteps", {
                          steps: seg.estimatedSteps,
                          pct: seg.sharePct,
                        })}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-[var(--fg-muted)]">{t("lora.samples.hint")}</p>
            )}
          </div>

          <div className="lora-capacity">
            <button
              type="button"
              className="lora-capacity__trigger"
              onClick={() => setCapacityOpen((prev) => !prev)}
            >
              <div className="lora-capacity__header">
                <span className="lora-capacity__title-group">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--fg-secondary)]" />
                  <span className="lora-capacity__title">{t("lora.capacity.title")}</span>
                </span>
                <ChevronRight
                  className={`lora-capacity__chevron ${
                    capacityOpen ? "lora-capacity__chevron--open" : ""
                  }`}
                />
              </div>

              {!capacityOpen ? (
                <div
                  className={`lora-capacity__strip ${
                    activePreset !== "locon" ? "lora-capacity__strip--two" : ""
                  }`}
                >
                  <div className="lora-capacity__cell">
                    <span className="lora-capacity__cell-label">
                      {t("lora.capacity.mainNetwork")}
                    </span>
                    <span className="lora-capacity__cell-value font-mono">
                      {cfgDraft.networkDim} / {cfgDraft.networkAlpha}
                    </span>
                  </div>
                  {activePreset === "locon" ? (
                    <div className="lora-capacity__cell">
                      <span className="lora-capacity__cell-label">
                        {t("lora.capacity.convLayer")}
                      </span>
                      <span className="lora-capacity__cell-value font-mono">
                        {cfgDraft.convDim} / {cfgDraft.convAlpha}
                      </span>
                    </div>
                  ) : null}
                  <div className="lora-capacity__cell">
                    <span className="lora-capacity__cell-label">{t("lora.capacity.unetLr")}</span>
                    <span className="lora-capacity__cell-value font-mono">{cfgDraft.unetLr}</span>
                  </div>
                </div>
              ) : null}
            </button>

            {capacityOpen ? (
              <div className="lora-capacity__body text-xs">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1">
                    <span className="text-[var(--fg-secondary)]">{t("lora.create.trigger")}</span>
                    <Input
                      value={cfgDraft.triggerWord}
                      onChange={(e) => {
                        const triggerWord = e.currentTarget.value;
                        setCfgOverrides((prev) => ({ ...prev, triggerWord }));
                      }}
                      aria-label={t("lora.create.trigger")}
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="text-[var(--fg-secondary)]">
                      {t("lora.config.targetSteps")}
                    </span>
                    <Input
                      type="number"
                      value={cfgDraft.targetSteps}
                      onChange={(e) => {
                        const targetSteps = e.currentTarget.value;
                        setCfgOverrides((prev) => ({ ...prev, targetSteps }));
                      }}
                      aria-label={t("lora.config.targetSteps")}
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="text-[var(--fg-secondary)]">{t("lora.balanceBatch")}</span>
                    <Input
                      type="number"
                      value={cfgDraft.effectiveBatch}
                      onChange={(e) => {
                        const effectiveBatch = e.currentTarget.value;
                        setCfgOverrides((prev) => ({ ...prev, effectiveBatch }));
                      }}
                      aria-label={t("lora.balanceBatch")}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="space-y-1">
                    <span className="text-[var(--fg-secondary)]">
                      {t("lora.capacity.mainNetwork")}
                    </span>
                    <div className="lora-capacity__pair">
                      <Input
                        type="number"
                        value={cfgDraft.networkDim}
                        onChange={(e) => {
                          const networkDim = e.currentTarget.value;
                          setCfgOverrides((prev) => ({ ...prev, networkDim }));
                        }}
                        aria-label={t("lora.capDimAria")}
                      />
                      <span>/</span>
                      <Input
                        type="number"
                        value={cfgDraft.networkAlpha}
                        onChange={(e) => {
                          const networkAlpha = e.currentTarget.value;
                          setCfgOverrides((prev) => ({ ...prev, networkAlpha }));
                        }}
                        aria-label={t("lora.capAlphaAria")}
                      />
                    </div>
                  </div>

                  {activePreset === "locon" ? (
                    <div className="space-y-1">
                      <span className="text-[var(--fg-secondary)]">
                        {t("lora.capacity.convLayer")}
                      </span>
                      <div className="lora-capacity__pair">
                        <Input
                          type="number"
                          value={cfgDraft.convDim}
                          onChange={(e) => {
                            const convDim = e.currentTarget.value;
                            setCfgOverrides((prev) => ({ ...prev, convDim }));
                          }}
                          aria-label={t("lora.capConvDimAria")}
                        />
                        <span>/</span>
                        <Input
                          type="number"
                          value={cfgDraft.convAlpha}
                          onChange={(e) => {
                            const convAlpha = e.currentTarget.value;
                            setCfgOverrides((prev) => ({ ...prev, convAlpha }));
                          }}
                          aria-label={t("lora.capConvAlphaAria")}
                        />
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <span className="text-[var(--fg-secondary)]">{t("lora.capacity.unetLr")}</span>
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={cfgDraft.unetLr}
                        onChange={(e) => {
                          const unetLr = e.currentTarget.value;
                          setCfgOverrides((prev) => ({ ...prev, unetLr }));
                        }}
                        aria-label={t("lora.capacity.unetLr")}
                      />
                      {LR_PRESETS.map((p) => (
                        <button
                          key={p.label}
                          type="button"
                          data-active={
                            Math.abs((Number.parseFloat(cfgDraft.unetLr) || 0) - p.num) < 1e-8
                          }
                          className="lora-capacity__preset font-mono"
                          onClick={() => setCfgOverrides((prev) => ({ ...prev, unetLr: p.value }))}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleResetCapacity()}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{t("lora.capacity.reset")}</span>
                  </Button>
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
            ) : null}
          </div>

          {filterOpen ? (
            <div className="space-y-2.5 border-t border-[var(--border-hairline)] p-3 text-xs">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="lora-tag-settings__section">
                  <span className="font-medium text-[var(--fg-secondary)]">
                    {t("lora.filter.blacklistTitle")}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {blacklistTags.length === 0 ? (
                      <span className="text-[11px] text-[var(--fg-muted)]">
                        {t("lora.filter.blacklistEmpty")}
                      </span>
                    ) : (
                      blacklistTags.map((tg) => (
                        <span key={tg} className="lora-tag-settings__tag font-mono">
                          <span>{tg}</span>
                          <button
                            type="button"
                            aria-label={t("common.delete")}
                            onClick={() =>
                              setCfgOverrides((prev) => ({
                                ...prev,
                                blacklistText: blacklistTags.filter((x) => x !== tg).join(", "),
                              }))
                            }
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))
                    )}
                  </div>
                  <Input
                    value={cfgDraft.blacklistText}
                    onChange={(e) => {
                      const blacklistText = e.currentTarget.value;
                      setCfgOverrides((prev) => ({ ...prev, blacklistText }));
                    }}
                    placeholder={t("lora.filter.blacklistPlaceholder")}
                    aria-label={t("lora.filter.blacklistTitle")}
                  />
                </div>

                <div className="lora-tag-settings__section">
                  <span className="font-medium text-[var(--fg-secondary)]">
                    {t("lora.filter.keepTitle")}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {keepTags.length === 0 ? (
                      <span className="text-[11px] text-[var(--fg-muted)]">
                        {t("lora.filter.keepEmpty")}
                      </span>
                    ) : (
                      keepTags.map((tg) => (
                        <span
                          key={tg}
                          className="lora-tag-settings__tag lora-tag-settings__tag--keep font-mono"
                        >
                          <span>{tg}</span>
                          <button
                            type="button"
                            aria-label={t("common.delete")}
                            onClick={() =>
                              setCfgOverrides((prev) => ({
                                ...prev,
                                keepTagsText: keepTags.filter((x) => x !== tg).join(", "),
                              }))
                            }
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))
                    )}
                  </div>
                  <Input
                    value={cfgDraft.keepTagsText}
                    onChange={(e) => {
                      const keepTagsText = e.currentTarget.value;
                      setCfgOverrides((prev) => ({ ...prev, keepTagsText }));
                    }}
                    placeholder={t("lora.filter.keepPlaceholder")}
                    aria-label={t("lora.filter.keepTitle")}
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
                  <span>{t("lora.filter.saveRules")}</span>
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <Dialog open={createOpen} onOpenChange={onCreateOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("lora.create.title")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("lora.create.name")}</span>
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
                <span className="text-[var(--fg-secondary)]">{t("lora.create.preset")}</span>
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
                <span className="text-[var(--fg-secondary)]">{t("lora.create.predType")}</span>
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
              <span className="text-[var(--fg-secondary)]">{t("lora.create.baseModel")}</span>
              {baseModels.length > 0 ? (
                <Select
                  value={createForm.baseModel}
                  onValueChange={(baseModel) =>
                    setCreateForm((prev) => ({
                      ...prev,
                      baseModel,
                      predictionType: isVPredModelName(baseModel) ? "vpred" : prev.predictionType,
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
                      predictionType: isVPredModelName(baseModel) ? "vpred" : prev.predictionType,
                    }));
                  }}
                  aria-label={t("lora.create.baseModel")}
                />
              )}
            </div>

            <div className="space-y-1">
              <span className="text-[var(--fg-secondary)]">{t("lora.create.trigger")}</span>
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
            <Button variant="ghost" onClick={() => onCreateOpenChange(false)}>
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

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={onDeleteOpenChange}
        title={t("common.delete")}
        description={t("lora.deleteDesc")}
        confirmLabel={t("common.delete")}
        variant="destructive"
        busy={busy}
        onConfirm={() => {
          if (!detail) return;
          void onDeleteProject(detail.summary.name).then(() => onDeleteOpenChange(false));
        }}
      />
    </div>
  );
}
