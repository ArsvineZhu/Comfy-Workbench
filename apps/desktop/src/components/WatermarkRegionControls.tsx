import { useEffect, useRef, useState } from "react";
import { Eraser, Loader2, Plus, ScanSearch, Undo2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { WatermarkRegions } from "@/hooks/useWatermarkRegions";
import { useI18n } from "@/i18n";

export function WatermarkRegionControls({ regions, disabled, showDetect = true, listRegions = false, hint = true, imageSize }: {
  regions: WatermarkRegions;
  disabled: boolean;
  showDetect?: boolean;
  listRegions?: boolean;
  hint?: boolean;
  imageSize?: { w: number; h: number } | null;
}) {
  const { t } = useI18n();
  const [manualOpen, setManualOpen] = useState(false);
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const [coordinates, setCoordinates] = useState({ x: 75, y: 80, w: 20, h: 15 });
  useEffect(() => {
    if (manualOpen) firstInputRef.current?.focus();
  }, [manualOpen]);
  const valid = Object.values(coordinates).every(Number.isFinite) && coordinates.x >= 0 && coordinates.y >= 0 &&
    coordinates.x < 100 && coordinates.y < 100 && coordinates.w >= 0.1 && coordinates.h >= 0.1 &&
    coordinates.x + coordinates.w <= 100 && coordinates.y + coordinates.h <= 100;
  const addCoordinates = () => {
    if (!valid) return;
    const { x, y, w, h } = coordinates;
    regions.onChange([...regions.rects, { x: x / 100, y: y / 100, w: w / 100, h: h / 100 }]);
    setManualOpen(false);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5 text-[var(--fg-muted)]">
          {hint ? <span>{t("vision.watermark.hint")}</span> : null}
          {imageSize ? <Badge variant="outline" className="tabular-mono">{imageSize.w} × {imageSize.h}</Badge> : null}
          <Badge variant={regions.rects.length ? "red" : "outline"} className="tabular-mono">
            {t("lora.mask.countBadge", { count: regions.rects.length })}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {showDetect ? <Button size="sm" variant="outline" disabled={disabled || regions.detecting}
            onClick={() => void regions.detect().catch(() => undefined)}>
            {regions.detecting ? <Loader2 className="h-3 w-3 animate-spin" /> : <ScanSearch className="h-3 w-3" />}
            {t(regions.detecting ? "vision.watermark.detecting" : "vision.watermark.detect")}
          </Button> : null}
          <Button size="icon-sm" variant="outline" disabled={disabled || regions.rects.length >= 32}
            onClick={() => setManualOpen((open) => !open)} aria-label={t("vision.watermark.addCoordinates")} aria-expanded={manualOpen}>
            <Plus className="h-3 w-3" />
          </Button>
          <Button size="sm" variant="outline" disabled={disabled || !regions.rects.length}
            onClick={() => regions.onChange(regions.rects.slice(0, -1))}><Undo2 className="h-3 w-3" /> {t("lora.mask.undo")}</Button>
          <Button size="sm" variant="outline" disabled={disabled || !regions.rects.length}
            onClick={() => regions.onChange([])}><Eraser className="h-3 w-3" /> {t("lora.mask.clear")}</Button>
        </div>
      </div>
      {manualOpen ? <div className="flex flex-wrap items-end gap-2">
        {(["x", "y", "w", "h"] as const).map((key, index) => (
          <label key={key} className="space-y-1 text-[10px] text-[var(--fg-muted)]">
            <span>{t(`vision.watermark.${key}`)} %</span>
            <Input ref={index === 0 ? firstInputRef : undefined} className="w-18" type="number" min={0} max={100} step={1}
              value={coordinates[key]} onChange={(event) => setCoordinates((old) => ({ ...old, [key]: Number(event.target.value) }))} />
          </label>
        ))}
        <Button size="sm" variant="secondary" disabled={disabled || regions.rects.length >= 32 || !valid} onClick={addCoordinates}>
          {t("vision.watermark.addRegion")}
        </Button>
      </div> : null}
      {regions.detecting ? <p role="status" className="text-xs text-[var(--fg-muted)]">{t("vision.watermark.firstDownload")}</p> : null}
      {regions.status ? <p role="status" className="text-xs text-[var(--fg-muted)]">{regions.status}</p> : null}
      {regions.candidates.length ? <div className="flex flex-wrap items-center gap-2 text-xs" aria-live="polite">
        <span>{t("vision.watermark.suggestions", { count: regions.candidates.length })}</span>
        {regions.candidates.map((candidate, index) => <Button key={index} size="sm" variant="outline"
          disabled={disabled || regions.rects.length >= 32} onClick={() => regions.accept([candidate])}>
          {t("vision.watermark.acceptOne", { number: index + 1, score: Math.round(candidate.confidence * 100) })}
        </Button>)}
        <Button size="sm" variant="secondary" disabled={disabled || regions.rects.length >= 32}
          onClick={() => regions.accept(regions.candidates)}>{t("vision.watermark.acceptAll")}</Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => void regions.dismiss()}>{t("vision.watermark.dismiss")}</Button>
      </div> : null}
      {listRegions && regions.rects.length ? <div className="flex flex-wrap gap-1.5">
        {regions.rects.map((rect, index) => <Button key={`${index}-${rect.x}-${rect.y}`} size="sm" variant="outline"
          disabled={disabled} onClick={() => regions.onChange(regions.rects.filter((_, item) => item !== index))}
          aria-label={t("vision.watermark.removeRegion", { count: index + 1 })}>
          {t("vision.watermark.regionLabel", { count: index + 1 })}<X className="h-3 w-3" />
        </Button>)}
      </div> : null}
    </div>
  );
}
