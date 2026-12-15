import { useState } from "react";
import {
  ChevronRight,
  Filter,
  RotateCcw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type {
  LoraProjectConfig,
  LoraProjectDetail,
  ModelSpec,
  TrainingPlanView,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, ConfirmDialog, Input } from "../../ui";
import {
  LoraCreateProjectDialog,
  type LoraCreateProjectFormInput,
} from "./LoraCreateProjectDialog";
import { LoraTagPolicyPanel } from "./LoraTagPolicyPanel";
import {
  computeGroupBalance,
  defaultProjectConfig,
  resolveVPredFlags,
  splitCaptionTags,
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
  readonly onCreateProject: (input: LoraCreateProjectFormInput) => Promise<void>;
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
            <LoraTagPolicyPanel
              blacklistText={cfgDraft.blacklistText}
              keepTagsText={cfgDraft.keepTagsText}
              busy={busy}
              onChangeBlacklistText={(blacklistText) =>
                setCfgOverrides((prev) => ({ ...prev, blacklistText }))
              }
              onChangeKeepTagsText={(keepTagsText) =>
                setCfgOverrides((prev) => ({ ...prev, keepTagsText }))
              }
              onSave={handleSaveConfig}
            />
          ) : null}
        </div>
      ) : null}

      <LoraCreateProjectDialog
        open={createOpen}
        baseModels={baseModels}
        busy={busy}
        onOpenChange={onCreateOpenChange}
        onCreateProject={onCreateProject}
      />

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
