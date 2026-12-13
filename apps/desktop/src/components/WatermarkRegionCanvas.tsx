import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { X } from "lucide-react";
import type { WatermarkCandidateDto, WatermarkRegionRect } from "@comfy-workbench/protocol";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

interface DragDraft { startX: number; startY: number; curX: number; curY: number }

function normalizeBox(draft: DragDraft): WatermarkRegionRect {
  return {
    x: Number(Math.min(draft.startX, draft.curX).toFixed(4)),
    y: Number(Math.min(draft.startY, draft.curY).toFixed(4)),
    w: Number(Math.abs(draft.curX - draft.startX).toFixed(4)),
    h: Number(Math.abs(draft.curY - draft.startY).toFixed(4)),
  };
}

function position(rect: WatermarkRegionRect): CSSProperties {
  return { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` };
}

export function WatermarkRegionCanvas({ children, rects, candidates, editing, disabled, onChange, className, style,
  removeOnImage = true }: {
  children: ReactNode;
  rects: WatermarkRegionRect[];
  candidates: WatermarkCandidateDto[];
  editing: boolean;
  disabled: boolean;
  onChange: (next: WatermarkRegionRect[]) => void;
  className?: string;
  style?: CSSProperties;
  removeOnImage?: boolean;
}) {
  const { t } = useI18n();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragDraft | null>(null);
  const point = (clientX: number, clientY: number) => {
    const bounds = boxRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;
    return { x: Math.min(1, Math.max(0, (clientX - bounds.left) / bounds.width)),
      y: Math.min(1, Math.max(0, (clientY - bounds.top) / bounds.height)) };
  };
  const finish = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const rect = normalizeBox(drag);
    setDrag(null);
    if (rect.w >= 0.005 && rect.h >= 0.005 && rects.length < 32) onChange([...rects, rect]);
  };
  const preview = drag ? normalizeBox(drag) : null;
  return (
    <div ref={boxRef} style={style} className={cn("relative", className, editing && "select-none touch-none cursor-crosshair")}
      onPointerDown={(event) => {
        if (!editing || disabled || event.button !== 0) return;
        const start = point(event.clientX, event.clientY);
        if (!start) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({ startX: start.x, startY: start.y, curX: start.x, curY: start.y });
      }}
      onPointerMove={(event) => {
        if (!drag) return;
        const next = point(event.clientX, event.clientY);
        if (next) setDrag((current) => current ? { ...current, curX: next.x, curY: next.y } : null);
      }} onPointerUp={finish} onPointerCancel={() => setDrag(null)}>
      {children}
      {editing ? <>
        {rects.map((rect, index) => (
          <div key={`${index}-${rect.x}-${rect.y}-${rect.w}-${rect.h}`} style={position(rect)}
            className="absolute border-2 border-[var(--geist-red)] bg-red-500/30">
            {removeOnImage ? <button type="button" disabled={disabled} aria-label={t("vision.watermark.removeRegion", { count: index + 1 })}
              onPointerDown={(event) => event.stopPropagation()} onClick={(event) => {
                event.stopPropagation(); onChange(rects.filter((_, item) => item !== index));
              }} className="absolute -right-2 -top-2 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--geist-red)] text-white shadow hover:brightness-110 cursor-pointer">
              <X className="h-2.5 w-2.5" />
            </button> : null}
          </div>
        ))}
        {candidates.map((rect, index) => (
          <div key={`candidate-${index}`} style={position(rect)} className="pointer-events-none absolute border-2 border-dashed border-[var(--geist-amber)] bg-amber-400/20">
            <span className="absolute left-0 top-0 rounded-br bg-[var(--geist-amber)] px-1 text-[10px] font-bold text-black">{index + 1}</span>
          </div>
        ))}
        {preview && (preview.w > 0 || preview.h > 0) ? <div style={position(preview)}
          className="pointer-events-none absolute border-2 border-dashed border-[var(--geist-amber)] bg-amber-400/20" /> : null}
      </> : null}
    </div>
  );
}
