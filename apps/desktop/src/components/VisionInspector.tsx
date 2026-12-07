import { FolderPlus, ListMinus, Loader2, RefreshCw, Sparkles } from "lucide-react";
import type { VisionComputeMode } from "@/api/system";
import { VisionWatermarkPanel } from "@/components/VisionWatermarkPanel";
import type { WatermarkRegions } from "@/hooks/useWatermarkRegions";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n";
import "./VisionInspector.css";

interface VisionInspectorProps {
  selectedSha: string | null;
  hasMask: boolean;
  hasProjects: boolean;
  analyzing: boolean;
  analysisError: string;
  onShowAnalysisError: () => void;
  tagThreshold: number;
  colorCount: number;
  useMask: boolean;
  threshold: number;
  visionCompute: VisionComputeMode;
  onTagThresholdChange: (value: number) => void;
  onColorCountChange: (value: number) => void;
  onUseMaskChange: (value: boolean) => void;
  onThresholdChange: (value: number) => void;
  onVisionComputeChange: (value: VisionComputeMode) => void;
  onAnalyze: (paletteOnly: boolean) => void;
  onOpenLoraDialog: () => void;
  onRemove: () => void;
  watermark: WatermarkRegions;
  watermarkEnabled: boolean;
  onWatermarkEnabledChange: (value: boolean) => void;
  watermarkConfidence: number;
  onWatermarkConfidenceChange: (value: number) => void;
  regionEditing: boolean;
  onRegionEditingChange: (value: boolean) => void;
  regionDirty: boolean;
  regionSaving: boolean;
  onSaveRegions: () => void;
  onDiscardRegions: () => void;
}

export function VisionInspector({
  selectedSha,
  hasMask,
  hasProjects,
  analyzing,
  analysisError,
  onShowAnalysisError,
  tagThreshold,
  colorCount,
  useMask,
  threshold,
  visionCompute,
  onTagThresholdChange,
  onColorCountChange,
  onUseMaskChange,
  onThresholdChange,
  onVisionComputeChange,
  onAnalyze,
  onOpenLoraDialog,
  onRemove,
  watermark,
  watermarkEnabled,
  onWatermarkEnabledChange,
  watermarkConfidence,
  onWatermarkConfidenceChange,
  regionEditing,
  onRegionEditingChange,
  regionDirty,
  regionSaving,
  onSaveRegions,
  onDiscardRegions,
}: VisionInspectorProps) {
  const { t } = useI18n();

  return (
    <aside className="flex w-[276px] shrink-0 min-h-0 flex-col border-l border-[var(--border-hairline)] bg-[var(--bg-surface)]/50">
      <div className="vision-inspector__scroll min-h-0 flex-1 overflow-y-auto">
      <div className="space-y-3">
        <div className="text-[11px] font-semibold tracking-tight text-[var(--fg-primary)]">
          {t("vision.inspector.displayGroup")}
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[var(--fg-secondary)]">{t("vision.inspector.tagThreshold")}</span>
            <span className="tabular-mono">{tagThreshold.toFixed(2)}</span>
          </div>
          <Slider
            value={tagThreshold}
            min={0.1}
            max={0.8}
            step={0.02}
            aria-label={t("vision.inspector.tagThreshold")}
            onValueChange={onTagThresholdChange}
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[var(--fg-secondary)]">{t("vision.inspector.colorCount")}</span>
            <span className="tabular-mono">{colorCount}</span>
          </div>
          <Slider
            value={colorCount}
            min={3}
            max={8}
            step={1}
            aria-label={t("vision.inspector.colorCount")}
            onValueChange={onColorCountChange}
          />
        </div>
      </div>

      <div className="vision-inspector__section space-y-3">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-semibold text-[var(--fg-primary)]">{t("vision.inspector.u2netGroup")}</span>
          <Switch checked={useMask} onCheckedChange={onUseMaskChange} aria-label={t("vision.inspector.u2netGroup")} />
        </div>

        {useMask ? (
          <div className="space-y-2.5">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--fg-secondary)]">{t("vision.inspector.subjectThreshold")}</span>
                <span className="tabular-mono">{threshold.toFixed(2)}</span>
              </div>
              <Slider
                value={threshold}
                min={0.2}
                max={0.85}
                step={0.05}
                aria-label={t("vision.inspector.subjectThreshold")}
                onValueChange={onThresholdChange}
              />
            </div>

            {hasMask ? (
              <Button
                size="sm"
                variant="secondary"
                className="w-full"
                disabled={analyzing || !selectedSha}
                onClick={() => onAnalyze(true)}
              >
                <RefreshCw className="h-3 w-3" />
                {t("vision.inspector.repaletteOnly")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <VisionWatermarkPanel regions={watermark} enabled={watermarkEnabled} onEnabledChange={onWatermarkEnabledChange}
        confidence={watermarkConfidence} onConfidenceChange={onWatermarkConfidenceChange} editing={regionEditing}
        onEditingChange={onRegionEditingChange} dirty={regionDirty} saving={regionSaving}
        onSave={onSaveRegions} onDiscard={onDiscardRegions} />
      <div className="vision-inspector__section space-y-1">
          <span className="text-[11px] text-[var(--fg-secondary)]">{t("vision.inspector.computeLocation")}</span>
          <Select value={visionCompute} onValueChange={(v) => onVisionComputeChange(v as VisionComputeMode)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t("vision.inspector.computeAuto")}</SelectItem>
              <SelectItem value="cloud">{t("vision.inspector.computeCloud")}</SelectItem>
              <SelectItem value="local">{t("vision.inspector.computeLocal")}</SelectItem>
            </SelectContent>
          </Select>
      </div>
      </div>

      <div className="vision-inspector__footer shrink-0 space-y-2.5 border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]">
        {analysisError ? <button type="button" className="vision-inspector__error" onClick={onShowAnalysisError}>
          {t("vision.inspector.analysisError")}
        </button> : null}
        <Button
          variant="primary"
          className="w-full"
          disabled={analyzing || !selectedSha}
          onClick={() => onAnalyze(false)}
        >
          {analyzing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {analyzing ? t("vision.inspector.analyzing") : t("vision.inspector.analyze")}
        </Button>

        <div className="grid grid-cols-2 gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={!selectedSha || !hasProjects}
            onClick={onOpenLoraDialog}
          >
            <FolderPlus className="h-3 w-3" />
            {t("vision.inspector.addToLora")}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={!selectedSha}
            onClick={onRemove}
          >
            <ListMinus className="h-3 w-3" />
            {t("vision.inspector.deleteAsset")}
          </Button>
        </div>
      </div>
    </aside>
  );
}
