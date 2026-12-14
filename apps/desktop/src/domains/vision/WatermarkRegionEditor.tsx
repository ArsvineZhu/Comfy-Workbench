import { useRef, useState, type CSSProperties } from "react";
import type { WatermarkRect } from "@comfy-workbench/protocol";
import { Check, Eraser, Loader2, Plus, RotateCcw, Save, ScanSearch, Undo2, X } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, Input, SafeImage, Slider, Switch } from "../../ui";
import { filterUncoveredCandidates, normalizeWatermarkRect, tx } from "./visionTypes";

interface DragBoxDraft {
  readonly startX: number;
  readonly startY: number;
  readonly curX: number;
  readonly curY: number;
}

function toNormalizedRect(draft: DragBoxDraft): WatermarkRect {
  return normalizeWatermarkRect({
    x: Math.min(draft.startX, draft.curX),
    y: Math.min(draft.startY, draft.curY),
    w: Math.abs(draft.curX - draft.startX),
    h: Math.abs(draft.curY - draft.startY),
  });
}

function rectCssPosition(rect: WatermarkRect): CSSProperties {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.w * 100}%`,
    height: `${rect.h * 100}%`,
  };
}

interface WatermarkRegionEditorProps {
  readonly sha256: string;
  readonly imageUrl: string;
  readonly confirmed: readonly WatermarkRect[];
  readonly candidates: readonly WatermarkRect[];
  readonly draftRects: readonly WatermarkRect[] | null;
  readonly preferGpu: boolean;
  readonly detecting: boolean;
  readonly saving: boolean;
  readonly occluded: boolean;
  readonly onDraftChange: (next: WatermarkRect[] | null) => void;
  readonly onDetect: (preferGpu: boolean) => Promise<void>;
  readonly onSave: (confirmed: readonly WatermarkRect[]) => Promise<void>;
}

export function WatermarkRegionEditor({
  sha256,
  imageUrl,
  confirmed,
  candidates,
  draftRects,
  preferGpu,
  detecting,
  saving,
  occluded,
  onDraftChange,
  onDetect,
  onSave,
}: WatermarkRegionEditorProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [minConfidence, setMinConfidence] = useState(0.25);
  const [drag, setDrag] = useState<DragBoxDraft | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualPct, setManualPct] = useState({ x: 76, y: 82, w: 20, h: 14, label: "watermark" });
  const [dismissedSha, setDismissedSha] = useState<string | null>(null);

  const activeRects = draftRects ?? confirmed;
  const isDirty = draftRects !== null;
  const visibleCandidates =
    dismissedSha === sha256 ? [] : filterUncoveredCandidates(activeRects, candidates, minConfidence);

  const resolvePoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const bounds = surfaceRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
      return null;
    }
    return {
      x: Math.min(1, Math.max(0, (clientX - bounds.left) / bounds.width)),
      y: Math.min(1, Math.max(0, (clientY - bounds.top) / bounds.height)),
    };
  };

  const commitDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) {
      return;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const created = toNormalizedRect(drag);
    setDrag(null);
    if (created.w >= 0.005 && created.h >= 0.005 && activeRects.length < 32) {
      onDraftChange([...activeRects, created]);
    }
  };

  const manualCoordsValid =
    Number.isFinite(manualPct.x) &&
    Number.isFinite(manualPct.y) &&
    Number.isFinite(manualPct.w) &&
    Number.isFinite(manualPct.h) &&
    manualPct.x >= 0 &&
    manualPct.y >= 0 &&
    manualPct.w >= 0.5 &&
    manualPct.h >= 0.5 &&
    manualPct.x + manualPct.w <= 100 &&
    manualPct.y + manualPct.h <= 100;

  const handleAddManualBox = () => {
    if (!manualCoordsValid || activeRects.length >= 32) {
      return;
    }
    const nextRect = normalizeWatermarkRect({
      x: manualPct.x / 100,
      y: manualPct.y / 100,
      w: manualPct.w / 100,
      h: manualPct.h / 100,
      label: manualPct.label.trim() || undefined,
    });
    onDraftChange([...activeRects, nextRect]);
    setEditing(true);
    setManualOpen(false);
  };

  const handleAcceptCandidates = (items: readonly WatermarkRect[]) => {
    const merged = [...activeRects];
    for (const item of items) {
      if (merged.length >= 32) {
        break;
      }
      merged.push(normalizeWatermarkRect(item));
    }
    onDraftChange(merged);
    setEditing(true);
  };

  const dragPreview = drag ? toNormalizedRect(drag) : null;

  return (
    <Card className="p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-[var(--fg-primary)]">
            {tx(locale, "水印与角标归一化遮罩编辑器", "Watermark Region Editor")}
          </h3>
          <Badge variant={activeRects.length > 0 ? "red" : "outline"}>
            {t("lora.mask.countBadge", { count: activeRects.length })}
          </Badge>
          {visibleCandidates.length > 0 ? (
            <Badge variant="amber">
              {t("vision.watermark.suggestions", { count: visibleCandidates.length })}
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
            <span>{t("vision.watermark.edit")}</span>
            <Switch
              checked={editing}
              disabled={occluded}
              aria-label={t("vision.watermark.edit")}
              onCheckedChange={setEditing}
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={detecting || saving}
            onClick={() => {
              setDismissedSha(null);
              void onDetect(preferGpu);
            }}
          >
            {detecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
            <span>{t(detecting ? "vision.watermark.detecting" : "vision.watermark.detect")}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving || activeRects.length >= 32}
            onClick={() => setManualOpen((v) => !v)}
            aria-label={t("vision.watermark.addCoordinates")}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{tx(locale, "坐标框", "Coords")}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving || activeRects.length === 0}
            onClick={() => onDraftChange(activeRects.slice(0, -1))}
          >
            <Undo2 className="h-3.5 w-3.5" />
            <span>{t("lora.mask.undo")}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={saving || activeRects.length === 0}
            onClick={() => onDraftChange([])}
          >
            <Eraser className="h-3.5 w-3.5" />
            <span>{t("lora.mask.clear")}</span>
          </Button>
          {isDirty ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => onDraftChange(null)}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t("vision.watermark.discard")}</span>
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={saving}
                onClick={() => void onSave(activeRects)}
              >
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                <span>{t("vision.watermark.save")}</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[var(--fg-secondary)]">
        <span>{t("vision.watermark.hint")}</span>
        <div className="flex items-center gap-2">
          <span>{t("vision.watermark.confidence")}</span>
          <div className="w-28">
            <Slider
              value={minConfidence}
              min={0.05}
              max={0.95}
              step={0.05}
              aria-label={t("vision.watermark.confidence")}
              onValueChange={setMinConfidence}
            />
          </div>
          <span className="font-mono text-[11px]">{Math.round(minConfidence * 100)}%</span>
        </div>
      </div>
      {manualOpen ? (
        <div className="flex flex-wrap items-end gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-xs">
          {(["x", "y", "w", "h"] as const).map((field) => (
            <div key={field} className="space-y-1">
              <span className="block text-[10px] text-[var(--fg-muted)]">{field.toUpperCase()} %</span>
              <Input
                type="number"
                min={0}
                max={100}
                step={0.5}
                value={manualPct[field]}
                aria-label={`Watermark ${field} percent`}
                onChange={(e) =>
                  setManualPct((prev) => ({ ...prev, [field]: Number(e.currentTarget.value) }))
                }
                className="w-20 font-mono"
              />
            </div>
          ))}
          <div className="space-y-1">
            <span className="block text-[10px] text-[var(--fg-muted)]">{tx(locale, "标签", "Label")}</span>
            <Input
              value={manualPct.label}
              aria-label="Watermark label"
              onChange={(e) => setManualPct((prev) => ({ ...prev, label: e.currentTarget.value }))}
              className="w-28"
            />
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!manualCoordsValid || saving}
            onClick={handleAddManualBox}
          >
            <Check className="h-3.5 w-3.5" />
            <span>{t("vision.watermark.addRegion")}</span>
          </Button>
        </div>
      ) : null}
      {editing && !occluded ? (
        <div className="flex items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-stage)] p-2">
          <div
            ref={surfaceRef}
            className="vision-wm-surface"
            data-editing={editing}
            data-testid="watermark-draw-surface"
            onPointerDown={(event) => {
              if (saving || event.button !== 0) {
                return;
              }
              const pt = resolvePoint(event.clientX, event.clientY);
              if (!pt) {
                return;
              }
              if (typeof event.currentTarget.setPointerCapture === "function") {
                event.currentTarget.setPointerCapture(event.pointerId);
              }
              setDrag({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
            }}
            onPointerMove={(event) => {
              if (!drag) {
                return;
              }
              const pt = resolvePoint(event.clientX, event.clientY);
              if (pt) {
                setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
              }
            }}
            onPointerUp={commitDrag}
            onPointerCancel={() => setDrag(null)}
          >
            <SafeImage
              src={imageUrl}
              alt={`Watermark canvas ${sha256}`}
              draggable={false}
              className="block max-h-[360px] w-auto select-none pointer-events-none"
            />
            {activeRects.map((rect, idx) => (
              <div
                key={`confirmed-${idx}-${rect.x}-${rect.y}`}
                style={rectCssPosition(rect)}
                className="vision-wm-box"
              >
                <button
                  type="button"
                  disabled={saving}
                  className="vision-wm-box__remove"
                  aria-label={t("vision.watermark.removeRegion", { count: idx + 1 })}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDraftChange(activeRects.filter((_, i) => i !== idx));
                  }}
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
            {visibleCandidates.map((cand, idx) => (
              <div
                key={`cand-${idx}-${cand.x}-${cand.y}`}
                style={rectCssPosition(cand)}
                className="vision-wm-box vision-wm-box--candidate"
              >
                <span className="inline-block bg-[var(--geist-amber)] px-1 text-[10px] font-bold text-black">
                  #{idx + 1} {cand.confidence !== undefined ? `${Math.round(cand.confidence * 100)}%` : ""}
                </span>
              </div>
            ))}
            {dragPreview && (dragPreview.w > 0 || dragPreview.h > 0) ? (
              <div style={rectCssPosition(dragPreview)} className="vision-wm-box vision-wm-box--candidate" />
            ) : null}
          </div>
        </div>
      ) : null}
      {visibleCandidates.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-[var(--fg-secondary)]">
            {t("vision.watermark.suggestions", { count: visibleCandidates.length })}:
          </span>
          {visibleCandidates.map((cand, idx) => (
            <Button
              key={`accept-${idx}-${cand.x}-${cand.y}`}
              size="sm"
              variant="outline"
              disabled={saving}
              onClick={() => handleAcceptCandidates([cand])}
            >
              {t("vision.watermark.acceptOne", {
                number: idx + 1,
                score: Math.round((cand.confidence ?? 1) * 100),
              })}
            </Button>
          ))}
          <Button
            size="sm"
            variant="secondary"
            disabled={saving}
            onClick={() => handleAcceptCandidates(visibleCandidates)}
          >
            {t("vision.watermark.acceptAll")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => setDismissedSha(sha256)}
          >
            {t("vision.watermark.dismiss")}
          </Button>
        </div>
      ) : null}
      {activeRects.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {activeRects.map((rect, idx) => (
            <span
              key={`chip-${idx}-${rect.x}-${rect.y}`}
              className="inline-flex items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-0.5 font-mono"
            >
              <span>
                #{idx + 1} [{Math.round(rect.x * 100)}%, {Math.round(rect.y * 100)}%, {Math.round(rect.w * 100)}×{Math.round(rect.h * 100)}%]
              </span>
              <button
                type="button"
                disabled={saving}
                aria-label={t("vision.watermark.removeRegion", { count: idx + 1 })}
                onClick={() => onDraftChange(activeRects.filter((_, i) => i !== idx))}
                className="text-[var(--fg-muted)] hover:text-[var(--geist-red)]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </Card>
  );
}
