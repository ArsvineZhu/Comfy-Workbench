import { MousePointer2 } from "lucide-react";
import { WatermarkRegionControls } from "@/components/WatermarkRegionControls";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import type { WatermarkRegions } from "@/hooks/useWatermarkRegions";
import { useI18n } from "@/i18n";
import { errorMessage } from "@/lib/utils";

export function VisionWatermarkPanel({ regions, enabled, onEnabledChange, confidence, onConfidenceChange,
  editing, onEditingChange, dirty, saving, onSave, onDiscard }: {
  regions: WatermarkRegions;
  enabled: boolean;
  onEnabledChange: (value: boolean) => void;
  confidence: number;
  onConfidenceChange: (value: number) => void;
  editing: boolean;
  onEditingChange: (value: boolean) => void;
  dirty: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  const unavailable = regions.cached.isPending || regions.cached.isError || saving;
  const showControls = editing || dirty || regions.candidates.length > 0 || regions.detecting || Boolean(regions.status);
  return (
    <section className="vision-inspector__section space-y-2.5">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="font-semibold text-[var(--fg-primary)]">{t("vision.watermark.enable")}
          <span className="ml-1.5 font-normal text-[var(--fg-muted)]">{t("vision.watermark.local")}</span>
        </span>
        <Switch checked={enabled} onCheckedChange={onEnabledChange} aria-label={t("vision.watermark.enable")} />
      </div>
      {enabled ? <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] text-[var(--fg-secondary)]">
          <span>{t("vision.watermark.confidence")}</span><span className="tabular-mono">{confidence.toFixed(2)}</span>
        </div>
        <Slider value={[confidence]} min={0.25} max={0.9} step={0.05}
          aria-label={t("vision.watermark.confidence")} onValueChange={(values) => values[0] !== undefined && onConfidenceChange(values[0])} />
      </div> : null}
      <Button size="sm" variant={editing ? "secondary" : "outline"} className="w-full" disabled={unavailable}
        aria-pressed={editing} onClick={() => onEditingChange(!editing)}>
        <MousePointer2 className="h-3 w-3" /> {t("vision.watermark.edit")}
      </Button>
      {regions.cached.isError ? <div className="space-y-2 text-xs text-[var(--fg-muted)]">
        <p>{errorMessage(regions.cached.error)}</p>
        <Button size="sm" variant="outline" onClick={() => void regions.cached.refetch()}>{t("studio.retry")}</Button>
      </div> : showControls ? <WatermarkRegionControls regions={regions} disabled={unavailable} showDetect={false} listRegions hint={editing} />
        : regions.rects.length ? <p className="text-[11px] text-[var(--fg-muted)]">{t("lora.mask.countBadge", { count: regions.rects.length })}</p> : null}
      {dirty ? <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" disabled={unavailable} onClick={onSave}>{t("vision.watermark.save")}</Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={onDiscard}>{t("vision.watermark.discard")}</Button>
      </div> : null}
    </section>
  );
}
