import { useEffect, useRef, useState } from "react";
import { fetchBlob } from "@/api/http";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

export type SubjectPreviewMode = "original" | "cutout" | "overlay";

interface VisionSubjectCanvasProps {
  imageUrl: string;
  maskUrl: string | null;
  mode: SubjectPreviewMode;
  threshold: number;
  alt?: string;
  className?: string;
}

interface SourceCache {
  url: string;
  width: number;
  height: number;
  pixels: ImageData;
}

interface MaskCache {
  url: string;
  width: number;
  height: number;
  alpha: Uint8Array;
}

const MAX_PREVIEW_DIM = 1024;

async function loadImageBitmap(url: string, signal: AbortSignal): Promise<ImageBitmap> {
  const blob = await fetchBlob(url, { mode: "cors", signal });
  return createImageBitmap(blob);
}

function fitPreviewSize(rawWidth: number, rawHeight: number): { width: number; height: number } {
  const maxDim = Math.max(1, rawWidth, rawHeight);
  if (maxDim <= MAX_PREVIEW_DIM) {
    return { width: Math.max(1, rawWidth), height: Math.max(1, rawHeight) };
  }
  const scale = MAX_PREVIEW_DIM / maxDim;
  return {
    width: Math.max(1, Math.round(rawWidth * scale)),
    height: Math.max(1, Math.round(rawHeight * scale)),
  };
}

export function VisionSubjectCanvas({
  imageUrl,
  maskUrl,
  mode,
  threshold,
  alt,
  className,
}: VisionSubjectCanvasProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sourceCacheRef = useRef<SourceCache | null>(null);
  const maskCacheRef = useRef<MaskCache | null>(null);
  const scratchRef = useRef<ImageData | null>(null);

  const [renderTick, setRenderTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setError(null);

    const srcReady = sourceCacheRef.current?.url === imageUrl;
    const maskNeeded = maskUrl !== null;
    const maskReady = !maskNeeded || maskCacheRef.current?.url === maskUrl;

    if (srcReady && maskReady) {
      setLoading(false);
      return;
    }

    setLoading(!srcReady);

    const load = async () => {
      try {
        let src = sourceCacheRef.current;
        if (!src || src.url !== imageUrl) {
          const bitmap = await loadImageBitmap(imageUrl, controller.signal);
          try {
            if (cancelled) {
              return;
            }
            const { width, height } = fitPreviewSize(bitmap.width, bitmap.height);
            const off = document.createElement("canvas");
            off.width = width;
            off.height = height;
            const offCtx = off.getContext("2d");
            if (!offCtx) {
              throw new Error("Canvas 2D context unavailable");
            }
            offCtx.drawImage(bitmap, 0, 0, width, height);
            src = {
              url: imageUrl,
              width,
              height,
              pixels: offCtx.getImageData(0, 0, width, height),
            };
            sourceCacheRef.current = src;
          } finally {
            bitmap.close();
          }
        }

        if (maskUrl && maskCacheRef.current?.url !== maskUrl) {
          const maskBitmap = await loadImageBitmap(maskUrl, controller.signal);
          try {
            if (cancelled) {
              return;
            }
            const maskOff = document.createElement("canvas");
            maskOff.width = src.width;
            maskOff.height = src.height;
            const maskCtx = maskOff.getContext("2d");
            if (maskCtx) {
              maskCtx.drawImage(maskBitmap, 0, 0, src.width, src.height);
              const rawMask = maskCtx.getImageData(0, 0, src.width, src.height).data;
              const total = src.width * src.height;
              const alpha = new Uint8Array(total);
              for (let i = 0; i < total; i += 1) {
                alpha[i] = rawMask[i * 4] ?? 0;
              }
              maskCacheRef.current = { url: maskUrl, width: src.width, height: src.height, alpha };
            }
          } finally {
            maskBitmap.close();
          }
        } else if (!maskUrl) {
          maskCacheRef.current = null;
        }

        if (!cancelled) {
          setLoading(false);
          setRenderTick((n) => n + 1);
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        if (!cancelled) {
          const canvas = canvasRef.current;
          const ctx = canvas?.getContext("2d");
          if (canvas && ctx) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
          }
          setLoading(false);
          setError(err instanceof Error ? err.message : "Failed to load preview");
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [imageUrl, maskUrl]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const src = sourceCacheRef.current;
    if (!canvas || !src || src.url !== imageUrl) {
      return;
    }

    const draw = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return;
      }

      if (canvas.width !== src.width || canvas.height !== src.height) {
        canvas.width = src.width;
        canvas.height = src.height;
      }

      const activeMask =
        maskUrl &&
        maskCacheRef.current?.url === maskUrl &&
        maskCacheRef.current.width === src.width &&
        maskCacheRef.current.height === src.height
          ? maskCacheRef.current
          : null;

      if (mode === "original" || !activeMask) {
        ctx.putImageData(src.pixels, 0, 0);
        return;
      }

      const total = src.width * src.height;
      let out = scratchRef.current;
      if (!out || out.width !== src.width || out.height !== src.height) {
        out = ctx.createImageData(src.width, src.height);
        scratchRef.current = out;
      }

      const srcData = src.pixels.data;
      const outData = out.data;
      const maskData = activeMask.alpha;
      const softBand = 0.06;
      const low = Math.max(0, threshold - softBand);
      const high = Math.min(1, threshold + softBand);
      const span = Math.max(1e-4, high - low);

      for (let i = 0; i < total; i += 1) {
        const m = (maskData[i] ?? 0) / 255;
        let fg = 1;
        if (m <= low) {
          fg = 0;
        } else if (m < high) {
          const ratio = (m - low) / span;
          fg = ratio * ratio * (3 - 2 * ratio);
        }

        const px = i * 4;
        const r = srcData[px] ?? 0;
        const g = srcData[px + 1] ?? 0;
        const b = srcData[px + 2] ?? 0;
        const a = srcData[px + 3] ?? 255;

        if (mode === "cutout") {
          outData[px] = r;
          outData[px + 1] = g;
          outData[px + 2] = b;
          outData[px + 3] = Math.round(a * fg);
        } else {
          const bgWeight = (1 - fg) * 0.65;
          const edgeWeight = fg > 0.12 && fg < 0.88 ? 0.35 : 0;
          outData[px] = Math.round(r * (1 - bgWeight) + 12 * bgWeight + 10 * edgeWeight);
          outData[px + 1] = Math.round(g * (1 - bgWeight) + 18 * bgWeight + 132 * edgeWeight);
          outData[px + 2] = Math.round(b * (1 - bgWeight) + 32 * bgWeight + 255 * edgeWeight);
          outData[px + 3] = a;
        }
      }

      ctx.putImageData(out, 0, 0);
    };

    const rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, [imageUrl, maskUrl, mode, threshold, renderTick]);

  return (
    <div
      className={cn(
        "relative flex h-full w-full items-center justify-center overflow-hidden rounded-lg",
        mode === "cutout" ? "checkerboard-bg" : "bg-[var(--bg-app)]",
        className,
      )}
    >
      <canvas
        ref={canvasRef}
        aria-label={alt ?? t("vision.canvas.alt")}
        data-image-loaded={!loading && !error && sourceCacheRef.current?.url === imageUrl}
        className="motion-image block h-full w-full object-contain"
      />
      {loading ? (
        <span className="absolute rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)]/85 px-2.5 py-1 text-[11px] text-[var(--fg-secondary)]">
          {t("vision.canvas.rendering")}
        </span>
      ) : null}
      {error ? (
        <span className="absolute rounded-md border border-[var(--geist-red)]/35 bg-[var(--geist-red-soft)] px-2.5 py-1 text-[11px] text-[var(--geist-red)]">
          {error}
        </span>
      ) : null}
      {!loading && !error && mode !== "original" && !maskUrl ? (
        <span className="absolute bottom-2.5 left-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)]/90 px-2 py-0.5 text-[11px] text-[var(--fg-secondary)]">
          {t("vision.canvas.noMaskHint")}
        </span>
      ) : null}
    </div>
  );
}
