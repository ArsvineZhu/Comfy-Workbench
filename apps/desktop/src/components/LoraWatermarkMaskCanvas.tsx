import { useEffect, useRef, useState } from "react";
import { Eraser, ImageOff, Undo2, X } from "lucide-react";
import type { LoraMaskRect } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

interface LoraWatermarkMaskCanvasProps {
  imageUrl: string;
  alt: string;
  rects: LoraMaskRect[];
  disabled: boolean;
  onChange: (next: LoraMaskRect[]) => void;
}

interface DragDraft {
  startX: number;
  startY: number;
  curX: number;
  curY: number;
}

function normalizeBox(draft: DragDraft): LoraMaskRect {
  const x = Math.min(draft.startX, draft.curX);
  const y = Math.min(draft.startY, draft.curY);
  const w = Math.abs(draft.curX - draft.startX);
  const h = Math.abs(draft.curY - draft.startY);
  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

export function LoraWatermarkMaskCanvas({
  imageUrl,
  alt,
  rects,
  disabled,
  onChange,
}: LoraWatermarkMaskCanvasProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragDraft | null>(null);
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setDrag(null);
    setImgSize(null);
    setImgFailed(false);
  }, [imageUrl]);

  const pointFromEvent = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const el = boxRef.current;
    if (!el) {
      return null;
    }
    const bounds = el.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) {
      return null;
    }
    const x = Math.min(1, Math.max(0, (clientX - bounds.left) / bounds.width));
    const y = Math.min(1, Math.max(0, (clientY - bounds.top) / bounds.height));
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || imgFailed || e.button !== 0) {
      return;
    }
    const pt = pointFromEvent(e.clientX, e.clientY);
    if (!pt) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ startX: pt.x, startY: pt.y, curX: pt.x, curY: pt.y });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) {
      return;
    }
    const pt = pointFromEvent(e.clientX, e.clientY);
    if (pt) {
      setDrag((prev) => (prev ? { ...prev, curX: pt.x, curY: pt.y } : null));
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) {
      return;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const rect = normalizeBox(drag);
    setDrag(null);
    if (rect.w >= 0.005 && rect.h >= 0.005 && rects.length < 32) {
      onChange([...rects, rect]);
    }
  };

  const previewRect = drag ? normalizeBox(drag) : null;

  return (
    <div className="space-y-2">
      <div className="flex min-h-[280px] items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
        {imgFailed ? (
          <div className="flex flex-col items-center gap-1.5 py-10 text-xs text-[var(--fg-muted)]">
            <ImageOff className="h-6 w-6" />
            <span>无法加载原图，请刷新扫描磁盘或移除该条目</span>
          </div>
        ) : (
          <div
            ref={boxRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={() => setDrag(null)}
            className="relative inline-block max-w-full select-none touch-none cursor-crosshair"
          >
            <img
              src={imageUrl}
              alt={alt}
              draggable={false}
              onLoad={(e) => setImgSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
              onError={() => setImgFailed(true)}
              className="block max-h-[54vh] max-w-full w-auto h-auto pointer-events-none select-none rounded-sm"
            />
            {rects.map((r, idx) => (
              <div
                key={`${idx}-${r.x}-${r.y}-${r.w}-${r.h}`}
                style={{
                  left: `${r.x * 100}%`,
                  top: `${r.y * 100}%`,
                  width: `${r.w * 100}%`,
                  height: `${r.h * 100}%`,
                }}
                className="absolute border-2 border-[var(--geist-red)] bg-red-500/30"
              >
                <button
                  type="button"
                  disabled={disabled}
                  title="删除此蒙版框"
                  aria-label={`删除蒙版框 ${idx + 1}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onChange(rects.filter((_, i) => i !== idx));
                  }}
                  className="absolute -right-2 -top-2 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--geist-red)] text-white shadow hover:brightness-110 cursor-pointer"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
            {previewRect && (previewRect.w > 0 || previewRect.h > 0) ? (
              <div
                style={{
                  left: `${previewRect.x * 100}%`,
                  top: `${previewRect.y * 100}%`,
                  width: `${previewRect.w * 100}%`,
                  height: `${previewRect.h * 100}%`,
                }}
                className="pointer-events-none absolute border-2 border-dashed border-[var(--geist-amber)] bg-amber-400/20"
              />
            ) : null}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5 text-[var(--fg-muted)]">
          <span>左键拖拽框选角标水印区域，训练时自动屏蔽该区域损失</span>
          {imgSize ? <Badge variant="outline" className="tabular-mono">{imgSize.w}x{imgSize.h}</Badge> : null}
          <Badge variant={rects.length > 0 ? "red" : "outline"} className="tabular-mono">
            已框选 {rects.length} 处
          </Badge>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || rects.length === 0}
            onClick={() => onChange(rects.slice(0, -1))}
          >
            <Undo2 className="h-3 w-3" />
            撤销
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || rects.length === 0}
            onClick={() => onChange([])}
          >
            <Eraser className="h-3 w-3" />
            清空蒙版
          </Button>
        </div>
      </div>
    </div>
  );
}
