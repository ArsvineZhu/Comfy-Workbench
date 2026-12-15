import { useState } from "react";
import { Download, FolderPlus, RefreshCw, RotateCcw, Shield, Sparkles, Trash2 } from "lucide-react";
import type {
  AssetSummary,
  JobView,
  SafetyLevel,
  VisionModelSpec,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Input, SegmentedControl, Slider, Switch } from "../../ui";
import {
  SAFETY_LEVEL_OPTIONS,
  formatSafetyLabel,
  formatSafetySource,
  safetyBadgeVariant,
  type VisionAnalysisOpts,
  type VisionTargetMode,
} from "./visionTypes";

export interface VisionInspectorPanelProps {
  readonly activeSummary: AssetSummary | undefined;
  readonly hasMask: boolean;
  readonly analysisOpts: VisionAnalysisOpts;
  readonly pendingSpecs: readonly VisionModelSpec[];
  readonly specsLoading: boolean;
  readonly downloadingModels: Readonly<Record<string, JobView>>;
  readonly downloadingPending: boolean;
  readonly analyzing: boolean;
  readonly deleting: boolean;
  readonly busy: boolean;
  readonly onChangeOpts: (patch: Partial<VisionAnalysisOpts>) => void;
  readonly onAnalyze: () => Promise<void>;
  readonly onDownloadModel: (key: string) => Promise<void>;
  readonly onScanSafety: (usePixai: boolean) => Promise<void>;
  readonly onSetOverride: (level: SafetyLevel, note?: string) => Promise<void>;
  readonly onClearOverride: () => Promise<void>;
  readonly onOpenLoraDialog: () => void;
  readonly onDeleteAsset: () => Promise<void>;
}

export function VisionInspectorPanel({
  activeSummary,
  hasMask,
  analysisOpts,
  pendingSpecs,
  specsLoading,
  downloadingModels,
  downloadingPending,
  analyzing,
  deleting,
  busy,
  onChangeOpts,
  onAnalyze,
  onDownloadModel,
  onScanSafety,
  onSetOverride,
  onClearOverride,
  onOpenLoraDialog,
  onDeleteAsset,
}: VisionInspectorPanelProps) {
  const { t } = useI18n();
  const [usePixai, setUsePixai] = useState(false);
  const [overrideNote, setOverrideNote] = useState("");
  const safety = activeSummary?.safety;
  const showScore = safety ? safety.source === "pixai" || safety.source === "fast" : false;

  return (
    <aside className="vision-inspector-col">
      <div className="vision-inspector__scroll">
        <div className="space-y-2.5 text-xs">
          <Button
            className="w-full"
            variant="primary"
            disabled={!activeSummary || analyzing}
            onClick={() => void onAnalyze()}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>
              {analyzing ? t("vision.inspector.analyzing") : t("vision.inspector.analyze")}
            </span>
          </Button>

          {activeSummary ? (
            <div className="grid grid-cols-2 gap-1.5">
              <Button size="sm" variant="secondary" onClick={onOpenLoraDialog}>
                <FolderPlus className="h-3.5 w-3.5" />
                <span>{t("vision.inspector.addToLora")}</span>
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="text-[var(--geist-red)]"
                disabled={deleting}
                onClick={() => void onDeleteAsset()}
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("vision.inspector.deleteAsset")}</span>
              </Button>
            </div>
          ) : null}

          {!specsLoading && pendingSpecs.length > 0 ? (
            <div className="vision-models-strip">
              <div className="text-[11px] font-medium text-[var(--fg-secondary)]">
                {t("vision.models.stripTitle")}
              </div>
              {pendingSpecs.map((sp) => {
                const dlJob = downloadingModels[sp.key];
                const pct =
                  dlJob?.progress && dlJob.progress.total > 0
                    ? Math.min(100, Math.round((dlJob.progress.step / dlJob.progress.total) * 100))
                    : null;
                return (
                  <div key={sp.key} className="vision-models-strip__row">
                    <span className="truncate text-[11px] text-[var(--fg-primary)]">{sp.name}</span>
                    {dlJob ? (
                      <Badge variant="blue">
                        {pct !== null
                          ? t("compute.downloadingPct", { pct })
                          : t("env.modelDownloading")}
                      </Badge>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={downloadingPending}
                        onClick={() => void onDownloadModel(sp.key)}
                      >
                        <Download className="h-3 w-3" />
                        <span>{t("env.modelDownload")}</span>
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>

        <div className="vision-inspector__section text-xs">
          <div className="flex flex-col gap-1.5">
            <div className="text-[11px] font-medium text-[var(--fg-muted)]">
              {t("vision.inspector.computeLocation")}
            </div>
            <SegmentedControl<VisionTargetMode>
              size="sm"
              value={analysisOpts.targetMode}
              onValueChange={(targetMode) => onChangeOpts({ targetMode })}
              aria-label={t("vision.inspector.computeLocation")}
              options={[
                { value: "auto", label: t("vision.inspector.computeAuto") },
                { value: "local", label: t("vision.inspector.computeLocal") },
                { value: "cloud", label: t("vision.inspector.computeCloud") },
              ]}
            />
          </div>

          <div className="flex items-center justify-between gap-2 text-[var(--fg-secondary)]">
            <span>{t("vision.inspectorGpu")}</span>
            <Switch
              checked={analysisOpts.preferGpu}
              onCheckedChange={(preferGpu) => onChangeOpts({ preferGpu })}
              aria-label={t("vision.inspectorGpu")}
            />
          </div>

          <div className="flex items-center justify-between gap-2 text-[var(--fg-secondary)]">
            <span>{t("vision.inspectorForce")}</span>
            <Switch
              checked={analysisOpts.force}
              onCheckedChange={(force) => onChangeOpts({ force })}
              aria-label={t("vision.inspectorForce")}
            />
          </div>
        </div>

        <div className="vision-inspector__section text-xs">
          <div className="font-semibold">{t("vision.inspector.displayGroup")}</div>
          <div className="space-y-1">
            <div className="flex justify-between text-[11px] text-[var(--fg-secondary)]">
              <span>{t("vision.inspector.tagThreshold")}</span>
              <span className="font-mono">{Math.round(analysisOpts.tagThreshold * 100)}%</span>
            </div>
            <Slider
              min={0.05}
              max={0.95}
              step={0.05}
              value={analysisOpts.tagThreshold}
              onValueChange={(tagThreshold) => onChangeOpts({ tagThreshold })}
              aria-label={t("vision.inspector.tagThreshold")}
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--fg-secondary)]">
            <span>{t("vision.results.hideMeta")}</span>
            <Switch
              checked={analysisOpts.hideMeta}
              onCheckedChange={(hideMeta) => onChangeOpts({ hideMeta })}
              aria-label={t("vision.results.hideMeta")}
            />
          </div>
          <div className="space-y-1">
            <div className="flex justify-between text-[11px] text-[var(--fg-secondary)]">
              <span>{t("vision.inspector.subjectThreshold")}</span>
              <span className="font-mono">{Math.round(analysisOpts.maskThreshold * 100)}%</span>
            </div>
            <Slider
              min={0.05}
              max={0.95}
              step={0.05}
              value={analysisOpts.maskThreshold}
              onValueChange={(maskThreshold) => onChangeOpts({ maskThreshold })}
              aria-label={t("vision.inspector.subjectThreshold")}
            />
          </div>
          <div className="space-y-1">
            <div className="flex justify-between text-[11px] text-[var(--fg-secondary)]">
              <span>{t("vision.inspector.colorCount")}</span>
              <span className="font-mono">{analysisOpts.colorCount}</span>
            </div>
            <Slider
              min={3}
              max={12}
              step={1}
              value={analysisOpts.colorCount}
              onValueChange={(colorCount) => onChangeOpts({ colorCount })}
              aria-label={t("vision.inspector.colorCount")}
            />
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--fg-secondary)]">
            <span>{t("vision.sampleMaskOnly")}</span>
            <Switch
              checked={analysisOpts.useSubjectMask && hasMask}
              disabled={!hasMask}
              onCheckedChange={(useSubjectMask) => onChangeOpts({ useSubjectMask })}
              aria-label={t("vision.sampleMaskOnly")}
            />
          </div>
          <div className="space-y-1">
            <div className="flex justify-between text-[11px] text-[var(--fg-secondary)]">
              <span>{t("vision.watermark.confidence")}</span>
              <span className="font-mono">{Math.round(analysisOpts.wmConfidence * 100)}%</span>
            </div>
            <Slider
              min={0.1}
              max={0.95}
              step={0.05}
              value={analysisOpts.wmConfidence}
              onValueChange={(wmConfidence) => onChangeOpts({ wmConfidence })}
              aria-label={t("vision.watermark.confidence")}
            />
          </div>
        </div>

        {safety ? (
          <div className="vision-inspector__section text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-semibold">
                <Shield className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                <span>{t("nsfw.safetyGroup")}</span>
              </span>
              <Badge variant={safetyBadgeVariant(safety.level)}>
                {formatSafetyLabel(safety.level, t)}
              </Badge>
            </div>
            <div className="flex items-center justify-between text-[11px] text-[var(--fg-secondary)]">
              <span>{formatSafetySource(safety.source, t)}</span>
              {showScore ? (
                <span className="font-mono">{(safety.score * 100).toFixed(1)}%</span>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">
                <Switch
                  id="vision-safety-pixai"
                  checked={usePixai}
                  onCheckedChange={setUsePixai}
                  aria-label={t("vision.nsfwDeepScan")}
                />
                <span>{t("vision.nsfwDeepScan")}</span>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void onScanSafety(usePixai)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("vision.nsfwRunScan")}</span>
              </Button>
            </div>
            <div className="space-y-1.5">
              <Input
                value={overrideNote}
                onChange={(e) => setOverrideNote(e.currentTarget.value)}
                placeholder={t("vision.nsfwNotePlaceholder")}
                aria-label={t("vision.nsfwNotePlaceholder")}
              />
              <div className="grid grid-cols-3 gap-1.5">
                {SAFETY_LEVEL_OPTIONS.map((lvl) => (
                  <Button
                    key={lvl}
                    size="sm"
                    variant={
                      safety.source === "manual" && safety.level === lvl ? "primary" : "outline"
                    }
                    disabled={busy}
                    onClick={() => void onSetOverride(lvl, overrideNote.trim() || undefined)}
                  >
                    <span className="truncate">{formatSafetyLabel(lvl, t)}</span>
                  </Button>
                ))}
              </div>
              {safety.source === "manual" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void onClearOverride()}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("vision.nsfwClearOverride")}</span>
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
