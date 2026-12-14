import { useEffect, useRef, useState } from "react";
import type { MediaPolicyMode, SafetyView } from "@comfy-workbench/protocol";
import { Eye, EyeOff, Maximize2, ShieldAlert } from "lucide-react";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Dialog, DialogContent, DialogHeader, DialogTitle, SafeImage, SegmentedControl, Slider } from "../../ui";
import { type SubjectPreviewMode, formatSafetyLabel, formatSafetySource, shouldOccludeAsset, tx } from "./visionTypes";

interface SourcePixels {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly imageData: ImageData;
}

interface MaskAlphaBuffer {
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly alpha: Uint8Array;
}

interface HydratedCanvasStatus {
  readonly mediaKey: string;
  readonly ready: boolean;
  readonly fallback: boolean;
  readonly tick: number;
}

const MAX_CANVAS_SIDE = 1024;

function clampPreviewDimensions(rawWidth: number, rawHeight: number): { width: number; height: number } {
  const safeW = Math.max(1, rawWidth);
  const safeH = Math.max(1, rawHeight);
  const maxDim = Math.max(safeW, safeH);
  if (maxDim <= MAX_CANVAS_SIDE) {
    return { width: safeW, height: safeH };
  }
  const ratio = MAX_CANVAS_SIDE / maxDim;
  return {
    width: Math.max(1, Math.round(safeW * ratio)),
    height: Math.max(1, Math.round(safeH * ratio)),
  };
}

function loadHtmlImage(url: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Unable to load media frame: ${url}`));
    img.src = url;
  });
}

interface VisionSubjectCanvasProps {
  readonly sha256: string;
  readonly blobUrl: string;
  readonly maskUrl: string | null;
  readonly hasMask: boolean;
  readonly mode: SubjectPreviewMode;
  readonly threshold: number;
  readonly safety: SafetyView;
  readonly policyMode: MediaPolicyMode;
  readonly revealed: boolean;
  readonly onModeChange: (mode: SubjectPreviewMode) => void;
  readonly onThresholdChange: (threshold: number) => void;
  readonly onToggleReveal: () => void;
  readonly onMarkSafeOverride: () => void;
}

export function VisionSubjectCanvas({
  sha256,
  blobUrl,
  maskUrl,
  hasMask,
  mode,
  threshold,
  safety,
  policyMode,
  revealed,
  onModeChange,
  onThresholdChange,
  onToggleReveal,
  onMarkSafeOverride,
}: VisionSubjectCanvasProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const srcCacheRef = useRef<SourcePixels | null>(null);
  const maskCacheRef = useRef<MaskAlphaBuffer | null>(null);
  const mediaKey = `${blobUrl}|${hasMask && maskUrl ? maskUrl : ""}`;
  const [hydration, setHydration] = useState<HydratedCanvasStatus>({
    mediaKey: "",
    ready: false,
    fallback: false,
    tick: 0,
  });
  const [zoomOpen, setZoomOpen] = useState(false);

  const isCurrentHydration = hydration.mediaKey === mediaKey;
  const canvasReady = isCurrentHydration && hydration.ready;
  const fallbackImgMode = isCurrentHydration && hydration.fallback;
  const renderTick = isCurrentHydration ? hydration.tick : 0;

  const occluded = shouldOccludeAsset(safety, policyMode, revealed);
  const effectiveMode: SubjectPreviewMode = hasMask && maskUrl ? mode : "original";

  useEffect(() => {
    let cancelled = false;

    const hydratePixels = async () => {
      try {
        await Promise.resolve();
        if (cancelled) return;
        const isJsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
        const probe = document.createElement("canvas");
        const probeCtx = isJsdom ? null : probe.getContext("2d");
        if (!probeCtx) {
          if (!cancelled) {
            setHydration({ mediaKey, ready: false, fallback: true, tick: 0 });
          }
          return;
        }

        let src = srcCacheRef.current;
        if (!src || src.url !== blobUrl) {
          const img = await loadHtmlImage(blobUrl);
          if (cancelled) return;
          const dims = clampPreviewDimensions(img.naturalWidth || img.width || 512, img.naturalHeight || img.height || 512);
          probe.width = dims.width;
          probe.height = dims.height;
          probeCtx.drawImage(img, 0, 0, dims.width, dims.height);
          src = {
            url: blobUrl,
            width: dims.width,
            height: dims.height,
            imageData: probeCtx.getImageData(0, 0, dims.width, dims.height),
          };
          srcCacheRef.current = src;
        }

        if (hasMask && maskUrl) {
          if (!maskCacheRef.current || maskCacheRef.current.url !== maskUrl || maskCacheRef.current.width !== src.width) {
            const maskImg = await loadHtmlImage(maskUrl);
            if (cancelled) return;
            const maskCanvas = document.createElement("canvas");
            maskCanvas.width = src.width;
            maskCanvas.height = src.height;
            const maskCtx = maskCanvas.getContext("2d");
            if (maskCtx) {
              maskCtx.drawImage(maskImg, 0, 0, src.width, src.height);
              const rgba = maskCtx.getImageData(0, 0, src.width, src.height).data;
              const total = src.width * src.height;
              const alpha = new Uint8Array(total);
              for (let idx = 0; idx < total; idx += 1) {
                alpha[idx] = rgba[idx * 4] ?? 0;
              }
              maskCacheRef.current = {
                url: maskUrl,
                width: src.width,
                height: src.height,
                alpha,
              };
            }
          }
        } else {
          maskCacheRef.current = null;
        }

        if (!cancelled) {
          setHydration((prev) => ({
            mediaKey,
            ready: true,
            fallback: false,
            tick: prev.tick + 1,
          }));
        }
      } catch {
        if (!cancelled) {
          setHydration({ mediaKey, ready: false, fallback: true, tick: 0 });
        }
      }
    };

    void hydratePixels();
    return () => {
      cancelled = true;
    };
  }, [blobUrl, hasMask, maskUrl, mediaKey]);

  useEffect(() => {
    if (fallbackImgMode || !canvasReady || renderTick <= 0) {
      return;
    }
    const canvas = canvasRef.current;
    const src = srcCacheRef.current;
    if (!canvas || !src || src.url !== blobUrl) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      queueMicrotask(() => {
        setHydration((prev) => ({ ...prev, fallback: true, ready: false }));
      });
      return;
    }
    if (canvas.width !== src.width || canvas.height !== src.height) {
      canvas.width = src.width;
      canvas.height = src.height;
    }
    const maskBuf =
      hasMask && maskUrl && maskCacheRef.current?.url === maskUrl ? maskCacheRef.current : null;
    if (effectiveMode === "original" || !maskBuf) {
      ctx.putImageData(src.imageData, 0, 0);
      return;
    }
    const total = src.width * src.height;
    const out = ctx.createImageData(src.width, src.height);
    const srcBytes = src.imageData.data;
    const outBytes = out.data;
    const maskAlpha = maskBuf.alpha;
    const softBand = 0.06;
    const low = Math.max(0, threshold - softBand);
    const high = Math.min(1, threshold + softBand);
    const span = Math.max(0.0001, high - low);
    for (let i = 0; i < total; i += 1) {
      const m = (maskAlpha[i] ?? 0) / 255;
      let fg = 1;
      if (m <= low) {
        fg = 0;
      } else if (m < high) {
        const u = (m - low) / span;
        fg = u * u * (3 - 2 * u);
      }
      const px = i * 4;
      const r = srcBytes[px] ?? 0;
      const g = srcBytes[px + 1] ?? 0;
      const b = srcBytes[px + 2] ?? 0;
      const a = srcBytes[px + 3] ?? 255;
      if (effectiveMode === "mask") {
        const gray = Math.round(fg * 255);
        outBytes[px] = gray;
        outBytes[px + 1] = gray;
        outBytes[px + 2] = gray;
        outBytes[px + 3] = 255;
      } else if (effectiveMode === "cutout") {
        outBytes[px] = r;
        outBytes[px + 1] = g;
        outBytes[px + 2] = b;
        outBytes[px + 3] = Math.round(a * fg);
      } else {
        const bgDim = (1 - fg) * 0.66;
        const rim = fg > 0.14 && fg < 0.86 ? 0.36 : 0;
        outBytes[px] = Math.round(r * (1 - bgDim) + 14 * bgDim + 20 * rim);
        outBytes[px + 1] = Math.round(g * (1 - bgDim) + 22 * bgDim + 150 * rim);
        outBytes[px + 2] = Math.round(b * (1 - bgDim) + 38 * bgDim + 255 * rim);
        outBytes[px + 3] = a;
      }
    }
    ctx.putImageData(out, 0, 0);
  }, [blobUrl, canvasReady, effectiveMode, fallbackImgMode, hasMask, maskUrl, renderTick, threshold]);

  const modeOptions: readonly { value: SubjectPreviewMode; label: string; disabled?: boolean }[] = [
    { value: "original", label: tx(locale, "原图", "Original") },
    { value: "overlay", label: tx(locale, "主体高亮", "Overlay"), disabled: !hasMask },
    { value: "cutout", label: tx(locale, "透明抠图", "Cutout"), disabled: !hasMask },
    { value: "mask", label: tx(locale, "U²-Net 蒙版", "Mask"), disabled: !hasMask },
  ];
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          size="sm"
          value={effectiveMode}
          onValueChange={onModeChange}
          options={modeOptions}
          aria-label={tx(locale, "主体蒙版预览模式", "Subject mask preview mode")}
        />
        <div className="flex flex-wrap items-center gap-2">
          {hasMask ? (
            <div className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
              <span>{t("vision.inspector.subjectThreshold")}</span>
              <div className="w-28">
                <Slider
                  value={threshold}
                  min={0.15}
                  max={0.9}
                  step={0.05}
                  aria-label={t("vision.inspector.subjectThreshold")}
                  onValueChange={onThresholdChange}
                />
              </div>
              <span className="font-mono text-[11px]">{threshold.toFixed(2)}</span>
            </div>
          ) : (
            <Badge variant="outline">
              {tx(locale, "尚未生成 U²-Net 主体蒙版", "U²-Net mask not generated yet")}
            </Badge>
          )}
          {safety.level !== "safe" || safety.blurred ? (
            <Button size="sm" variant="outline" onClick={onToggleReveal}>
              {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              <span>{revealed ? t("nsfw.hideShort") : t("nsfw.showShort")}</span>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={occluded}
            onClick={() => setZoomOpen(true)}
            aria-label={tx(locale, "放大预览", "Zoom preview")}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      <div
        className={`vision-stage-box ${effectiveMode === "cutout" ? "vision-stage-box--checker" : ""}`}
      >
        {fallbackImgMode || !canvasReady ? (
          <SafeImage
            src={effectiveMode === "mask" && maskUrl ? maskUrl : blobUrl}
            alt={t("vision.canvas.alt")}
            data-occluded={occluded}
            className={`vision-stage-canvas ${occluded && policyMode === "hide" ? "opacity-0" : ""}`}
          />
        ) : null}
        <canvas
          ref={canvasRef}
          aria-label={t("vision.canvas.alt")}
          data-sha={sha256}
          data-occluded={occluded}
          className={`vision-stage-canvas ${fallbackImgMode || !canvasReady ? "hidden" : ""} ${
            occluded && policyMode === "hide" ? "opacity-0" : ""
          }`}
        />
        {occluded ? (
          <div className="vision-occlude-overlay" data-testid="vision-failclosed-shield">
            <ShieldAlert className="h-6 w-6 text-[var(--geist-amber)]" />
            <div className="text-xs font-semibold">
              {formatSafetyLabel(safety.level, locale)} · {formatSafetySource(safety.source, locale)}
            </div>
            <p className="max-w-sm text-[11px] text-[var(--fg-secondary)]">
              {tx(
                locale,
                "遵循默认安全遮挡策略（Fail-Closed）：未核验或命中敏感阈值的图像默认遮挡。",
                "Fail-Closed media protection active: unverified or sensitive imagery is occluded until revealed or overridden.",
              )}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" variant="secondary" onClick={onToggleReveal}>
                <Eye className="h-3.5 w-3.5" />
                <span>{tx(locale, "临时查看", "Reveal Temporarily")}</span>
              </Button>
              <Button size="sm" variant="primary" onClick={onMarkSafeOverride}>
                <span>{tx(locale, "始终标为安全", "Always Mark Safe")}</span>
              </Button>
            </div>
          </div>
        ) : null}
      </div>
      <Dialog open={zoomOpen} onOpenChange={setZoomOpen}>
        <DialogContent className="max-w-4xl space-y-3">
          <DialogHeader>
            <DialogTitle>{tx(locale, "高清大图与蒙版检视", "Full-Resolution Mask Preview")}</DialogTitle>
          </DialogHeader>
          <div className="flex max-h-[75vh] items-center justify-center overflow-auto rounded-lg bg-[var(--bg-stage)] p-3">
            <SafeImage
              src={effectiveMode === "mask" && maskUrl ? maskUrl : blobUrl}
              alt={sha256}
              className="max-h-[70vh] w-auto object-contain"
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
