import { useRef, useState } from "react";
import { Crop } from "lucide-react";
import { useI18n } from "@/infra/i18n";
import { Button } from "./button";
import { Dialog, DialogContent, DialogTitle } from "./dialog";

export interface ScreenCropModalProps {
  open: boolean;
  imageDataUrl: string | null;
  onCancel: () => void;
  onConfirm: (croppedDataUrl: string) => void;
}

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface CropDragSession {
  readonly sessionKey: string;
  readonly dragging: boolean;
  readonly startPt: { x: number; y: number } | null;
  readonly rect: CropRect | null;
}

export function ScreenCropModal({
  open,
  imageDataUrl,
  onCancel,
  onConfirm,
}: ScreenCropModalProps) {
  const { t } = useI18n();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const currentKey = open ? (imageDataUrl ?? "") : "";
  const [session, setSession] = useState<CropDragSession>({
    sessionKey: currentKey,
    dragging: false,
    startPt: null,
    rect: null,
  });

  const activeSession: CropDragSession =
    session.sessionKey === currentKey
      ? session
      : { sessionKey: currentKey, dragging: false, startPt: null, rect: null };
  const { dragging, startPt, rect } = activeSession;

  const handleMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
    const y = Math.max(0, Math.min(bounds.height, event.clientY - bounds.top));
    setSession({
      sessionKey: currentKey,
      startPt: { x, y },
      rect: { x, y, w: 0, h: 0 },
      dragging: true,
    });
  };

  const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!dragging || !startPt) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const curX = Math.max(0, Math.min(bounds.width, event.clientX - bounds.left));
    const curY = Math.max(0, Math.min(bounds.height, event.clientY - bounds.top));
    setSession({
      sessionKey: currentKey,
      dragging: true,
      startPt,
      rect: {
        x: Math.min(startPt.x, curX),
        y: Math.min(startPt.y, curY),
        w: Math.abs(curX - startPt.x),
        h: Math.abs(curY - startPt.y),
      },
    });
  };

  const finishDrag = () => {
    if (dragging) {
      setSession({ ...activeSession, dragging: false });
    }
  };

  const confirmCrop = () => {
    const img = imgRef.current;
    if (!img || !imageDataUrl) return;
    const canvas = document.createElement("canvas");
    const displayW = img.clientWidth;
    const displayH = img.clientHeight;
    if (rect && rect.w >= 12 && rect.h >= 12 && displayW > 0 && displayH > 0) {
      const scaleX = img.naturalWidth / displayW;
      const scaleY = img.naturalHeight / displayH;
      const sx = Math.round(rect.x * scaleX);
      const sy = Math.round(rect.y * scaleY);
      const sw = Math.max(1, Math.round(rect.w * scaleX));
      const sh = Math.max(1, Math.round(rect.h * scaleY));
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        onConfirm(canvas.toDataURL("image/png"));
        return;
      }
    }
    canvas.width = img.naturalWidth || 1;
    canvas.height = img.naturalHeight || 1;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(img, 0, 0);
      onConfirm(canvas.toDataURL("image/png"));
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <DialogContent className="max-w-4xl p-4">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] pr-8 pb-3">
          <div className="flex items-center gap-2">
            <Crop className="h-4 w-4 text-[var(--fg-secondary)]" />
            <DialogTitle>{t("crop.title")}</DialogTitle>
          </div>
          <span className="text-[11px] text-[var(--fg-muted)]">{t("crop.hint")}</span>
        </div>

        <div className="mt-3 flex max-h-[70vh] items-center justify-center overflow-hidden rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
          {imageDataUrl ? (
            <div
              role="button"
              tabIndex={0}
              aria-label={t("crop.title")}
              className="relative inline-block cursor-crosshair select-none"
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={finishDrag}
              onMouseLeave={finishDrag}
              onKeyDown={(e) => {
                if (e.key === "Enter") confirmCrop();
              }}
            >
              <img
                ref={imgRef}
                src={imageDataUrl}
                alt={t("crop.title")}
                draggable={false}
                className="block max-h-[64vh] max-w-full object-contain"
              />
              {rect && rect.w > 2 && rect.h > 2 ? (
                <div
                  className="pointer-events-none absolute border border-[var(--geist-blue)] bg-[var(--geist-blue)]/15 shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]"
                  style={{
                    left: `${rect.x}px`,
                    top: `${rect.y}px`,
                    width: `${rect.w}px`,
                    height: `${rect.h}px`,
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="mt-3 flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={confirmCrop}>
            {t("crop.confirm")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
