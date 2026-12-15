import { useState } from "react";
import { Check, Crop, Plus, RotateCcw, Save, ScanSearch, Trash2, Undo2, X } from "lucide-react";
import type { WatermarkRect } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "../../ui";
import { normalizeWatermarkRect } from "./visionTypes";

export interface WatermarkRegionEditorProps {
  readonly regions: readonly WatermarkRect[];
  readonly visibleCandidates: readonly WatermarkRect[];
  readonly totalCandidates: number;
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly occluded: boolean;
  readonly detecting: boolean;
  readonly saving: boolean;
  readonly onDetect: () => Promise<void>;
  readonly onMarkOnCanvas: () => void;
  readonly onCommit: (next: WatermarkRect[]) => void;
  readonly onUndo: () => void;
  readonly onDiscard: () => void;
  readonly onDismissCandidates: () => void;
  readonly onSave: () => Promise<void>;
}

export function WatermarkRegionEditor({
  regions,
  visibleCandidates,
  totalCandidates,
  dirty,
  canUndo,
  occluded,
  detecting,
  saving,
  onDetect,
  onMarkOnCanvas,
  onCommit,
  onUndo,
  onDiscard,
  onDismissCandidates,
  onSave,
}: WatermarkRegionEditorProps) {
  const { t } = useI18n();
  const [coordForm, setCoordForm] = useState({
    open: false,
    x: "0.75",
    y: "0.85",
    w: "0.20",
    h: "0.10",
    label: "watermark",
  });

  const handleAddByCoordinates = () => {
    const parsed = normalizeWatermarkRect({
      x: Number.parseFloat(coordForm.x),
      y: Number.parseFloat(coordForm.y),
      w: Number.parseFloat(coordForm.w),
      h: Number.parseFloat(coordForm.h),
      label: coordForm.label.trim() || "manual",
    });
    if (parsed.w <= 0 || parsed.h <= 0) return;
    onCommit([...regions, parsed]);
    setCoordForm((prev) => ({ ...prev, open: false }));
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-xs">
            <Crop className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
            <span>{t("vision.tab.watermarks")}</span>
            <Badge variant={regions.length > 0 ? "amber" : "outline"}>
              {t("lora.mask.countBadge", { count: regions.length })}
            </Badge>
          </CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={detecting || saving}
              onClick={() => void onDetect()}
            >
              <ScanSearch className="h-3.5 w-3.5" />
              <span>
                {detecting ? t("vision.watermark.detecting") : t("vision.watermark.detect")}
              </span>
            </Button>
            <Button size="sm" variant="outline" disabled={occluded} onClick={onMarkOnCanvas}>
              <Crop className="h-3.5 w-3.5" />
              <span>{t("vision.watermark.edit")}</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setCoordForm((prev) => ({ ...prev, open: !prev.open }))}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("vision.watermark.addCoordinates")}</span>
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        {coordForm.open ? (
          <div className="grid grid-cols-2 gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs sm:grid-cols-6">
            {(
              [
                ["x", t("vision.watermark.x"), "0.75"],
                ["y", t("vision.watermark.y"), "0.85"],
                ["w", t("vision.watermark.w"), "0.20"],
                ["h", t("vision.watermark.h"), "0.10"],
                ["label", t("vision.wmLabelAria"), "watermark"],
              ] as const
            ).map(([field, label, placeholder]) => (
              <Input
                key={field}
                value={coordForm[field]}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setCoordForm((prev) => ({ ...prev, [field]: v }));
                }}
                aria-label={label}
                placeholder={placeholder}
              />
            ))}
            <Button size="sm" variant="primary" onClick={handleAddByCoordinates}>
              <Plus className="h-3.5 w-3.5" />
              <span>{t("vision.watermark.addRegion")}</span>
            </Button>
          </div>
        ) : null}

        {totalCandidates > 0 && visibleCandidates.length > 0 ? (
          <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {t("vision.watermark.suggestions", { count: visibleCandidates.length })}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onCommit([...regions, ...visibleCandidates])}
                >
                  <Check className="h-3.5 w-3.5" />
                  <span>{t("vision.watermark.acceptAll")}</span>
                </Button>
                <Button size="sm" variant="ghost" onClick={onDismissCandidates}>
                  <span>{t("vision.watermark.dismiss")}</span>
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {visibleCandidates.map((cand, idx) => (
                <Button
                  key={`accept-cand-${idx}`}
                  size="sm"
                  variant="outline"
                  onClick={() => onCommit([...regions, cand])}
                >
                  <span>
                    {t("vision.watermark.acceptOne", {
                      number: idx + 1,
                      score: Math.round((cand.confidence ?? 1) * 100),
                    })}
                  </span>
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {regions.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {regions.map((rect, idx) => (
              <span key={`pill-${idx}-${rect.x}`} className="vision-tag-pill font-mono">
                <span>
                  #{idx + 1} ({rect.x.toFixed(2)},{rect.y.toFixed(2)} {rect.w.toFixed(2)}×
                  {rect.h.toFixed(2)})
                </span>
                <button
                  type="button"
                  aria-label={t("vision.watermark.removeRegion", { count: idx + 1 })}
                  className="text-[var(--fg-muted)] hover:text-[var(--geist-red)]"
                  onClick={() => onCommit(regions.filter((_, i) => i !== idx))}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--fg-muted)]">{t("vision.watermark.none")}</p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" disabled={!canUndo || saving} onClick={onUndo}>
              <Undo2 className="h-3.5 w-3.5" />
              <span>{t("lora.mask.undo")}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={regions.length === 0 || saving}
              onClick={() => onCommit([])}
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{t("lora.mask.clear")}</span>
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            {dirty ? (
              <Button size="sm" variant="outline" disabled={saving} onClick={onDiscard}>
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t("vision.watermark.discard")}</span>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              disabled={!dirty || saving}
              onClick={() => void onSave()}
            >
              <Save className="h-3.5 w-3.5" />
              <span>{t("vision.watermark.save")}</span>
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
