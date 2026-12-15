import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Brush, Eraser, Info, Maximize2, RotateCcw, Save, Undo2, X } from "lucide-react";
import type { AssetSummary, MediaPolicyMode, WatermarkRect } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { mediaUrl } from "../../infra/ipc";
import { useUiTuning } from "../../infra/query";
import {
  Button,
  ImageLightbox,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SafeMediaFrame,
  SegmentedControl,
  Slider,
  rectFromDrag,
  toNormalizedPoint,
  type DragPointBox,
} from "../../ui";
import {
  normalizeWatermarkRect,
  shortSha,
  summarizeAssetDimensions,
  type SubjectPreviewMode,
} from "./visionTypes";

export interface VisionSubjectCanvasProps {
  readonly summary: AssetSummary;
  readonly mode: SubjectPreviewMode;
  readonly hasMask: boolean;
  readonly maskThreshold: number;
  readonly occluded: boolean;
  readonly policyMode: MediaPolicyMode;
  readonly revealed: boolean;
  readonly watermarkRegions: readonly WatermarkRect[];
  readonly watermarkCandidates: readonly WatermarkRect[];
  readonly watermarkDirty: boolean;
  readonly watermarkCanUndo: boolean;
  readonly watermarkSaving: boolean;
  readonly lastProvider?: string;
  readonly onModeChange: (next: SubjectPreviewMode) => void;
  readonly onToggleReveal: () => void;
  readonly onQuickMarkSafe: () => void;
  readonly onCommitWatermarks: (next: WatermarkRect[]) => void;
  readonly onUndoWatermarks: () => void;
  readonly onDiscardWatermarks: () => void;
  readonly onSaveWatermarks: () => Promise<void>;
}

type BrushTool = "none" | "paint" | "erase";

function computePreviewDims(
  baseImage: HTMLImageElement,
  maxPreviewPx: number,
): { readonly width: number; readonly height: number } {
  const rawW = baseImage.naturalWidth || baseImage.width || 512;
  const rawH = baseImage.naturalHeight || baseImage.height || 512;
  const cap = Math.max(128, maxPreviewPx || 1024);
  const longest = Math.max(rawW, rawH);
  const scale = longest > cap ? cap / longest : 1;
  return {
    width: Math.max(1, Math.round(rawW * scale)),
    height: Math.max(1, Math.round(rawH * scale)),
  };
}

function renderSubjectComposite(
  canvas: HTMLCanvasElement,
  baseImage: HTMLImageElement,
  maskImage: HTMLImageElement | null,
  editCanvas: HTMLCanvasElement | null,
  offscreenMaskRef: MutableRefObject<HTMLCanvasElement | null>,
  mode: SubjectPreviewMode,
  threshold: number,
  maxPreviewPx: number,
): void {
  const { width, height } = computePreviewDims(baseImage, maxPreviewPx);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);

  if (mode === "original" || mode === "watermarks" || (!maskImage && !editCanvas)) {
    ctx.drawImage(baseImage, 0, 0, width, height);
    return;
  }

  ctx.drawImage(baseImage, 0, 0, width, height);
  const baseFrame = ctx.getImageData(0, 0, width, height);

  let maskCanvas = offscreenMaskRef.current;
  if (!maskCanvas) {
    maskCanvas = document.createElement("canvas");
    offscreenMaskRef.current = maskCanvas;
  }
  if (maskCanvas.width !== width || maskCanvas.height !== height) {
    maskCanvas.width = width;
    maskCanvas.height = height;
  }
  const maskCtx = maskCanvas.getContext("2d");
  if (!maskCtx) return;
  maskCtx.clearRect(0, 0, width, height);
  if (maskImage) maskCtx.drawImage(maskImage, 0, 0, width, height);
  if (editCanvas) maskCtx.drawImage(editCanvas, 0, 0, width, height);
  const maskFrame = maskCtx.getImageData(0, 0, width, height);

  const src = baseFrame.data;
  const msk = maskFrame.data;
  const cutoff = Math.min(254, Math.max(1, Math.round(threshold * 255)));

  for (let idx = 0; idx < src.length; idx += 4) {
    const maskLum = msk[idx] ?? 0;
    const maskAlpha = msk[idx + 3] ?? 255;
    const confidence = Math.round((maskLum * maskAlpha) / 255);
    const keep = confidence >= cutoff;

    if (mode === "mask") {
      const v = keep ? confidence : Math.round(confidence * 0.18);
      src[idx] = v;
      src[idx + 1] = v;
      src[idx + 2] = v;
      src[idx + 3] = 255;
    } else if (mode === "cutout") {
      src[idx + 3] = keep ? Math.max(185, confidence) : 0;
    } else if (mode === "overlay" && !keep) {
      src[idx] = Math.round((src[idx] ?? 0) * 0.25 + 14);
      src[idx + 1] = Math.round((src[idx + 1] ?? 0) * 0.28 + 20);
      src[idx + 2] = Math.round((src[idx + 2] ?? 0) * 0.4 + 44);
    }
  }
  ctx.putImageData(baseFrame, 0, 0);
}

export function VisionSubjectCanvas({
  summary,
  mode,
  hasMask,
  maskThreshold,
  occluded,
  policyMode,
  revealed,
  watermarkRegions,
  watermarkCandidates,
  watermarkDirty,
  watermarkCanUndo,
  watermarkSaving,
  lastProvider,
  onModeChange,
  onToggleReveal,
  onQuickMarkSafe,
  onCommitWatermarks,
  onUndoWatermarks,
  onDiscardWatermarks,
  onSaveWatermarks,
}: VisionSubjectCanvasProps) {
  const { t } = useI18n();
  const { subjectCanvasMaxPreviewPx } = useUiTuning();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const editCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenMaskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wmSurfaceRef = useRef<HTMLDivElement | null>(null);
  const paintingRef = useRef(false);
  const [brushTool, setBrushTool] = useState<BrushTool>("none");
  const [brushSize, setBrushSize] = useState(24);
  const [hasEdits, setHasEdits] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [dragBox, setDragBox] = useState<DragPointBox | null>(null);
  const [loadedPair, setLoadedPair] = useState<{
    sha: string;
    base: HTMLImageElement | null;
    mask: HTMLImageElement | null;
  }>({ sha: "", base: null, mask: null });

  const originalUrl = mediaUrl("original", summary.sha256);
  const maskUrl = mediaUrl("mask", summary.sha256);

  const activeMode: SubjectPreviewMode =
    !hasMask && !hasEdits && mode !== "original" && mode !== "watermarks" ? "original" : mode;
  const isWatermarkMode = activeMode === "watermarks";
  const needsCanvasComposite =
    activeMode === "cutout" ||
    activeMode === "overlay" ||
    activeMode === "mask" ||
    brushTool !== "none" ||
    hasEdits;

  useEffect(() => {
    if (!needsCanvasComposite) return;
    if (loadedPair.sha === summary.sha256 && loadedPair.base && (!hasMask || loadedPair.mask)) {
      return;
    }
    let cancelled = false;
    if (loadedPair.sha !== summary.sha256) {
      editCanvasRef.current = null;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (!cancelled) {
        setLoadedPair((prev) => ({
          sha: summary.sha256,
          base: img,
          mask: hasMask && prev.sha === summary.sha256 ? prev.mask : null,
        }));
      }
    };
    img.src = originalUrl;

    if (hasMask) {
      const mImg = new Image();
      mImg.crossOrigin = "anonymous";
      mImg.onload = () => {
        if (!cancelled) {
          setLoadedPair((prev) => ({
            sha: summary.sha256,
            base: prev.sha === summary.sha256 ? prev.base : img,
            mask: mImg,
          }));
        }
      };
      mImg.src = maskUrl;
    }
    return () => {
      cancelled = true;
    };
  }, [
    hasMask,
    loadedPair.base,
    loadedPair.mask,
    loadedPair.sha,
    maskUrl,
    needsCanvasComposite,
    originalUrl,
    summary.sha256,
  ]);

  useEffect(() => {
    if (
      !needsCanvasComposite ||
      !canvasRef.current ||
      !loadedPair.base ||
      loadedPair.sha !== summary.sha256
    ) {
      return;
    }
    renderSubjectComposite(
      canvasRef.current,
      loadedPair.base,
      hasMask ? loadedPair.mask : null,
      editCanvasRef.current,
      offscreenMaskCanvasRef,
      activeMode,
      maskThreshold,
      subjectCanvasMaxPreviewPx,
    );
  }, [
    activeMode,
    hasMask,
    loadedPair,
    maskThreshold,
    needsCanvasComposite,
    subjectCanvasMaxPreviewPx,
    summary.sha256,
  ]);

  const paintStroke = useCallback(
    (clientX: number, clientY: number) => {
      if (brushTool === "none" || !canvasRef.current || !loadedPair.base) return;
      const rect = canvasRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const { width: w, height: h } = computePreviewDims(
        loadedPair.base,
        subjectCanvasMaxPreviewPx,
      );
      if (
        !editCanvasRef.current ||
        editCanvasRef.current.width !== w ||
        editCanvasRef.current.height !== h
      ) {
        const ec = editCanvasRef.current ?? document.createElement("canvas");
        ec.width = w;
        ec.height = h;
        const ectx = ec.getContext("2d");
        if (ectx && loadedPair.mask) ectx.drawImage(loadedPair.mask, 0, 0, w, h);
        editCanvasRef.current = ec;
      }
      const ctx = editCanvasRef.current.getContext("2d");
      if (!ctx) return;
      const px = ((clientX - rect.left) / rect.width) * w;
      const py = ((clientY - rect.top) / rect.height) * h;
      const radius = Math.max(4, (brushSize / rect.width) * w);
      ctx.save();
      ctx.beginPath();
      ctx.arc(px, py, radius, 0, Math.PI * 2);
      ctx.fillStyle = brushTool === "paint" ? "#ffffff" : "#000000";
      ctx.fill();
      ctx.restore();
      const targetMode: SubjectPreviewMode =
        mode === "original" || mode === "watermarks" ? "cutout" : mode;
      if (mode === "original" || mode === "watermarks") onModeChange("cutout");
      setHasEdits(true);
      renderSubjectComposite(
        canvasRef.current,
        loadedPair.base,
        hasMask ? loadedPair.mask : null,
        editCanvasRef.current,
        offscreenMaskCanvasRef,
        targetMode,
        maskThreshold,
        subjectCanvasMaxPreviewPx,
      );
    },
    [
      brushSize,
      brushTool,
      hasMask,
      loadedPair.base,
      loadedPair.mask,
      maskThreshold,
      mode,
      onModeChange,
      subjectCanvasMaxPreviewPx,
    ],
  );

  const handleWmPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (
      !isWatermarkMode ||
      occluded ||
      e.button !== 0 ||
      (e.target as HTMLElement).closest("button")
    )
      return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toNormalizedPoint(wmSurfaceRef.current, e.clientX, e.clientY);
    setDragBox({ sx: pt.x, sy: pt.y, cx: pt.x, cy: pt.y });
  };

  const handleWmPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragBox) return;
    const pt = toNormalizedPoint(wmSurfaceRef.current, e.clientX, e.clientY);
    setDragBox((prev) => (prev ? { ...prev, cx: pt.x, cy: pt.y } : null));
  };

  const handleWmPointerUp = () => {
    if (!dragBox) return;
    const rect = rectFromDrag(dragBox);
    setDragBox(null);
    if (rect.w >= 0.015 && rect.h >= 0.015) {
      onCommitWatermarks([
        ...watermarkRegions,
        normalizeWatermarkRect({ ...rect, label: "manual" }),
      ]);
    }
  };

  const handleWmPointerCancel = () => {
    setDragBox(null);
  };

  const stopBrushStroke = () => {
    paintingRef.current = false;
  };

  const draftPreviewRect: WatermarkRect | null = dragBox ? rectFromDrag(dragBox) : null;
  const hasDims = summary.width > 0 && summary.height > 0;
  const targetH = hasDims ? Math.min(summary.height, 480) : 320;
  const targetW = hasDims
    ? Math.max(140, Math.round((summary.width / summary.height) * targetH))
    : undefined;
  const stageStyle = hasDims
    ? { aspectRatio: `${summary.width} / ${summary.height}`, width: `min(100%, ${targetW}px)` }
    : { minHeight: "280px" };

  return (
    <div className="vision-preview space-y-2.5">
      <div className="vision-preview__modes-row">
        <SegmentedControl<SubjectPreviewMode>
          size="sm"
          value={activeMode}
          onValueChange={onModeChange}
          aria-label={t("vision.modeAria")}
          options={[
            { value: "original", label: t("vision.mode.original") },
            { value: "cutout", label: t("vision.mode.cutout"), disabled: !hasMask && !hasEdits },
            { value: "overlay", label: t("vision.mode.overlay"), disabled: !hasMask && !hasEdits },
            { value: "mask", label: t("vision.mode.mask"), disabled: !hasMask && !hasEdits },
            { value: "watermarks", label: t("vision.mode.watermarks") },
          ]}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          {isWatermarkMode ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={!watermarkCanUndo || watermarkSaving}
                onClick={onUndoWatermarks}
              >
                <Undo2 className="h-3.5 w-3.5" />
                <span>{t("lora.mask.undo")}</span>
              </Button>
              {watermarkDirty ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={watermarkSaving}
                    onClick={onDiscardWatermarks}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{t("vision.watermark.discard")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={watermarkSaving}
                    onClick={() => void onSaveWatermarks()}
                  >
                    <Save className="h-3.5 w-3.5" />
                    <span>{t("vision.watermark.save")}</span>
                  </Button>
                </>
              ) : null}
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant={brushTool === "paint" ? "primary" : "outline"}
                onClick={() => setBrushTool((prev) => (prev === "paint" ? "none" : "paint"))}
              >
                <Brush className="h-3.5 w-3.5" />
                <span>{t("vision.brushPaint")}</span>
              </Button>
              <Button
                size="sm"
                variant={brushTool === "erase" ? "primary" : "outline"}
                onClick={() => setBrushTool((prev) => (prev === "erase" ? "none" : "erase"))}
              >
                <Eraser className="h-3.5 w-3.5" />
                <span>{t("vision.brushErase")}</span>
              </Button>
              {hasEdits ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    editCanvasRef.current = null;
                    setHasEdits(false);
                    if (canvasRef.current && loadedPair.base) {
                      renderSubjectComposite(
                        canvasRef.current,
                        loadedPair.base,
                        hasMask ? loadedPair.mask : null,
                        null,
                        offscreenMaskCanvasRef,
                        activeMode,
                        maskThreshold,
                        subjectCanvasMaxPreviewPx,
                      );
                    }
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{t("vision.brushClear")}</span>
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {!isWatermarkMode && brushTool !== "none" ? (
        <div className="flex items-center gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs">
          <span className="text-[var(--fg-secondary)]">
            {t("vision.brushSize")}: <strong className="font-mono">{brushSize}px</strong>
          </span>
          <Slider
            className="max-w-xs flex-1"
            min={6}
            max={72}
            step={2}
            value={brushSize}
            onValueChange={setBrushSize}
            aria-label={t("vision.brushSize")}
          />
        </div>
      ) : null}

      <div className="vision-stage-slot">
        <SafeMediaFrame
          sha256={summary.sha256}
          safety={summary.safety}
          policy={policyMode}
          revealed={revealed}
          onToggleReveal={onToggleReveal}
          onQuickMarkSafe={onQuickMarkSafe}
          allowReveal
          allowOverride
          presentation="featured"
          noticeTestId="vision-failclosed-shield"
          style={stageStyle}
          className={`vision-stage-box ${activeMode === "cutout" ? "vision-stage-box--checker" : ""}`}
          topRightActions={
            <>
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("vision.imageInfoTitle")}
                    title={t("vision.imageInfoTitle")}
                  >
                    <Info className="h-3.5 w-3.5" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-64 space-y-1 text-xs">
                  <div className="font-semibold">{t("vision.imageInfoTitle")}</div>
                  <div className="font-mono text-[11px] text-[var(--fg-secondary)]">
                    {shortSha(summary.sha256, 20)}
                  </div>
                  <div className="text-[var(--fg-muted)]">{summarizeAssetDimensions(summary)}</div>
                  <div className="text-[var(--fg-muted)]">{summary.mimeType}</div>
                  {lastProvider ? (
                    <div className="font-mono text-[11px] text-[var(--geist-blue)]">
                      {lastProvider}
                    </div>
                  ) : null}
                </PopoverContent>
              </Popover>

              <Button
                size="icon-sm"
                variant="ghost"
                disabled={occluded}
                aria-label={t("vision.zoomPreview")}
                title={t("vision.zoomPreview")}
                onClick={() => setZoomOpen(true)}
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </Button>
            </>
          }
        >
          {isWatermarkMode ? (
            <div
              ref={wmSurfaceRef}
              data-editing={!occluded ? "true" : "false"}
              data-testid="watermark-draw-surface"
              className="vision-wm-surface"
              onPointerDown={handleWmPointerDown}
              onPointerMove={handleWmPointerMove}
              onPointerUp={handleWmPointerUp}
              onPointerCancel={handleWmPointerCancel}
              onLostPointerCapture={handleWmPointerCancel}
            >
              <img
                src={originalUrl}
                alt={t("vision.canvas.alt")}
                draggable={false}
                className="vision-stage-canvas select-none"
              />
              {!occluded
                ? watermarkRegions.map((rect, index) => (
                    <div
                      key={`confirmed-${index}-${rect.x}-${rect.y}`}
                      className="vision-wm-box"
                      style={{
                        left: `${rect.x * 100}%`,
                        top: `${rect.y * 100}%`,
                        width: `${rect.w * 100}%`,
                        height: `${rect.h * 100}%`,
                      }}
                    >
                      <button
                        type="button"
                        className="vision-wm-box__remove"
                        aria-label={t("vision.watermark.removeRegion", { count: index + 1 })}
                        onClick={() =>
                          onCommitWatermarks(
                            watermarkRegions.filter((_, itemIdx) => itemIdx !== index),
                          )
                        }
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))
                : null}
              {!occluded
                ? watermarkCandidates.map((cand, index) => (
                    <div
                      key={`cand-${index}-${cand.x}-${cand.y}`}
                      className="vision-wm-box vision-wm-box--candidate"
                      style={{
                        left: `${cand.x * 100}%`,
                        top: `${cand.y * 100}%`,
                        width: `${cand.w * 100}%`,
                        height: `${cand.h * 100}%`,
                      }}
                    />
                  ))
                : null}
              {!occluded && draftPreviewRect ? (
                <div
                  className="vision-wm-box"
                  style={{
                    left: `${draftPreviewRect.x * 100}%`,
                    top: `${draftPreviewRect.y * 100}%`,
                    width: `${draftPreviewRect.w * 100}%`,
                    height: `${draftPreviewRect.h * 100}%`,
                  }}
                />
              ) : null}
            </div>
          ) : needsCanvasComposite && loadedPair.base && loadedPair.sha === summary.sha256 ? (
            <canvas
              ref={canvasRef}
              data-painting={brushTool !== "none" ? "true" : "false"}
              className="vision-stage-canvas"
              onPointerDown={(e) => {
                if (brushTool === "none" || occluded) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                paintingRef.current = true;
                paintStroke(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => {
                if (paintingRef.current) paintStroke(e.clientX, e.clientY);
              }}
              onPointerUp={stopBrushStroke}
              onPointerCancel={stopBrushStroke}
              onLostPointerCapture={stopBrushStroke}
            />
          ) : (
            <img src={originalUrl} alt={t("vision.canvas.alt")} className="vision-stage-canvas" />
          )}
        </SafeMediaFrame>
      </div>

      {isWatermarkMode && !occluded ? (
        <p className="text-[11px] text-[var(--fg-muted)]">{t("vision.watermark.hint")}</p>
      ) : null}

      <ImageLightbox
        open={zoomOpen}
        onOpenChange={setZoomOpen}
        src={originalUrl}
        alt={t("vision.canvas.alt")}
        title={shortSha(summary.sha256, 12)}
        subtitle={summarizeAssetDimensions(summary)}
        sha256={summary.sha256}
        safety={summary.safety}
      />
    </div>
  );
}
