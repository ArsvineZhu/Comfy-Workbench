import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Minus, Plus, Scan, ShieldAlert, ShieldCheck } from "lucide-react";
import type { SafetyView } from "@comfy-workbench/protocol";
import { useI18n } from "@/infra/i18n";
import { useOpMutation } from "@/infra/query";
import { Button } from "./button";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { SafeImage } from "./SafeImage";
import { cn } from "./utils";

const SAFETY_INVALIDATE_DOMAINS = ["vision", "assets", "runs", "studio", "lora"] as const;

export interface ImageLightboxProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly src: string;
  readonly alt: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly sha256?: string;
  readonly safety?: SafetyView | null;
  readonly actions?: ReactNode;
  readonly onSafetyChange?: (next: SafetyView) => void;
}

export function ImageLightbox({
  open,
  onOpenChange,
  src,
  alt,
  title,
  subtitle,
  sha256,
  safety,
  actions,
  onSafetyChange,
}: ImageLightboxProps) {
  const { t } = useI18n();
  const [zoomState, setZoomState] = useState({ src, zoom: 1 });
  const [nat, setNat] = useState<{ src: string; w: number; h: number } | null>(null);
  const [patch, setPatch] = useState<{ sha: string; view: SafetyView } | null>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const overrideMut = useOpMutation("vision.nsfw.setOverride", {
    invalidateDomains: SAFETY_INVALIDATE_DOMAINS,
  });

  const zoom = zoomState.src === src ? zoomState.zoom : 1;
  const setZoom = (fn: (c: number) => number) =>
    setZoomState((p) => ({ src, zoom: fn(p.src === src ? p.zoom : 1) }));
  const dims = nat && nat.src === src && nat.w > 0 && nat.h > 0 ? nat : null;
  const effectiveSafety = sha256 && patch?.sha === sha256 ? patch.view : (safety ?? undefined);
  const isNsfw = effectiveSafety?.level === "explicit";
  const imageWidth = dims
    ? `calc(min(${dims.w}px, 100cqw - 2rem, (100cqh - 2rem) * ${dims.w / dims.h}) * ${zoom})`
    : undefined;

  useEffect(() => {
    const el = viewportRef.current;
    if (!open || !el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      setZoomState((p) => {
        const cur = p.src === src ? p.zoom : 1;
        return {
          src,
          zoom: Math.min(4, Math.max(1, Number((cur + (e.deltaY < 0 ? 0.25 : -0.25)).toFixed(2)))),
        };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [open, src]);

  const toggleSafety = async () => {
    if (!sha256 || sha256.startsWith("preview:") || overrideMut.isPending) return;
    const next = await overrideMut.mutateAsync({
      sha256,
      level: isNsfw ? "safe" : "explicit",
    });
    setPatch({ sha: sha256, view: next });
    onSafetyChange?.(next);
  };

  const startPan = (e: PointerEvent<HTMLDivElement>) => {
    if (
      e.pointerType !== "mouse" ||
      e.button !== 0 ||
      !(e.target instanceof Element) ||
      e.target.closest("button")
    )
      return;
    if (e.detail === 2) {
      setZoom((c) => (c > 1 ? 1 : 2));
      return;
    }
    if (zoom <= 1) return;
    dragRef.current = {
      x: e.clientX,
      y: e.clientY,
      left: e.currentTarget.scrollLeft,
      top: e.currentTarget.scrollTop,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        fullscreen
        aria-describedby={undefined}
        className="surface-stage media-lightbox"
      >
        <DialogTitle className="sr-only">{title ?? alt}</DialogTitle>
        <div className="media-lightbox__bar">
          {title || subtitle ? (
            <div className="mr-auto flex min-w-0 items-center gap-2 text-xs">
              {title ? <span className="truncate font-mono font-medium">{title}</span> : null}
              {subtitle ? <span className="truncate text-white/60">{subtitle}</span> : null}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {sha256 && !sha256.startsWith("preview:") ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={overrideMut.isPending}
                onClick={() => void toggleSafety()}
              >
                {isNsfw ? (
                  <ShieldCheck className="h-4 w-4 text-[var(--geist-green)]" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-[var(--geist-amber)]" />
                )}
                <span>{t(isNsfw ? "nsfw.markSafe" : "nsfw.markNsfw")}</span>
              </Button>
            ) : null}
            {actions}
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("prompts.zoomOut")}
              disabled={zoom <= 1}
              onClick={() => setZoom((c) => Math.max(1, c - 0.5))}
            >
              <Minus className="h-4 w-4" />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("prompts.fitImage")}
              onClick={() => setZoom(() => 1)}
            >
              <Scan className="h-4 w-4" />
              <span className="tabular-mono">{Math.round(zoom * 100)}%</span>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("prompts.zoomIn")}
              disabled={!imageWidth || zoom >= 4}
              onClick={() => setZoom((c) => Math.min(4, c + 0.5))}
            >
              <Plus className="h-4 w-4" />
            </Button>
          </div>
        </div>
        <div
          ref={viewportRef}
          className={cn(
            "media-lightbox__viewport",
            zoom > 1 && "cursor-grab active:cursor-grabbing",
          )}
          onPointerDown={startPan}
          onPointerMove={(e) =>
            dragRef.current &&
            e.currentTarget.scrollTo(
              dragRef.current.left - (e.clientX - dragRef.current.x),
              dragRef.current.top - (e.clientY - dragRef.current.y),
            )
          }
          onPointerCancel={() => {
            dragRef.current = null;
          }}
          onLostPointerCapture={() => {
            dragRef.current = null;
          }}
        >
          <div className="media-lightbox__canvas">
            <SafeImage
              src={src}
              sha256={sha256}
              safety={effectiveSafety}
              alt={alt}
              draggable={false}
              allowReveal
              allowOverride
              presentation="featured"
              wrapperClassName="rounded-md"
              className="block h-auto max-w-none object-contain"
              style={
                imageWidth
                  ? { width: imageWidth }
                  : { maxWidth: "calc(100cqw - 2rem)", maxHeight: "calc(100cqh - 2rem)" }
              }
              onLoad={({ currentTarget }) =>
                setNat({ src, w: currentTarget.naturalWidth, h: currentTarget.naturalHeight })
              }
            />
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
