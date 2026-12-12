import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Minus, Plus, Scan, ShieldAlert, ShieldCheck } from "lucide-react";
import { workbenchApi } from "@/api/http";
import { SafeImage } from "@/components/SafeImage";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useNsfwGuard, useNsfwVerdict } from "@/hooks/useNsfwGuard";
import { useI18n } from "@/i18n";
import { assetNsfwKey, hasExplicitPromptTags } from "@/lib/nsfw";
import { cn } from "@/lib/utils";

export type ViewerImage = Pick<React.ComponentProps<typeof SafeImage>, "nsfwKey" | "check" | "promptHint" | "knownVerdict"> & {
  src: string;
  alt: string;
};

export function ImageViewer({ image, onClose }: { image: ViewerImage; onClose: () => void }) {
  const { t } = useI18n();
  const [size, setSize] = useState<{ width: number; height: number }>();
  const [savingNsfw, setSavingNsfw] = useState(false);
  const { store } = useNsfwGuard();
  const sha = image.check?.sha256?.toLowerCase() ?? "";
  const verdictKey = image.nsfwKey ?? image.check?.id ?? (sha ? assetNsfwKey(sha) : "");
  const cached = useNsfwVerdict(verdictKey);
  const effectiveVerdict = cached ?? image.knownVerdict ?? undefined;
  const isNsfw = effectiveVerdict?.source === "manual"
    ? effectiveVerdict.isNsfw
    : Boolean(effectiveVerdict?.isNsfw || (image.promptHint && hasExplicitPromptTags(image.promptHint)));

  const handleToggleNsfw = async () => {
    if (!sha || savingNsfw) return;
    setSavingNsfw(true);
    try {
      const next = await workbenchApi.vision.setNsfwOverride(sha, !isNsfw);
      store.seedVerdict(assetNsfwKey(sha), next);
      store.seedVerdict(`asset-visual:${sha}`, next);
      if (verdictKey && verdictKey !== assetNsfwKey(sha) && verdictKey !== `asset-visual:${sha}`) {
        store.seedVerdict(verdictKey, next);
      }
    } catch {
      // keep current state on failure
    } finally {
      setSavingNsfw(false);
    }
  };

  const tools = sha ? (
    <Button
      size="sm"
      variant="ghost"
      disabled={savingNsfw}
      onClick={() => void handleToggleNsfw()}
    >
      {isNsfw ? <ShieldCheck className="h-4 w-4" /> : <ShieldAlert className="h-4 w-4" />}
      <span>{t(isNsfw ? "nsfw.markSafe" : "nsfw.markNsfw")}</span>
    </Button>
  ) : undefined;

  return (
    <ZoomableMediaDialog title={image.alt} size={size} tools={tools} onClose={onClose}>
      {(width) => (
        <SafeImage
          {...image}
          draggable={false}
          allowReveal
          presentation="featured"
          wrapperClassName="rounded-md"
          className="block h-auto max-w-none"
          style={width ? { width } : { maxWidth: "calc(100cqw - 2rem)", maxHeight: "calc(100cqh - 2rem)" }}
          onLoad={({ currentTarget }) => setSize({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
        />
      )}
    </ZoomableMediaDialog>
  );
}

export function ZoomableMediaDialog({ title, size, tools, onClose, children }: {
  title: string;
  size?: { width: number; height: number };
  tools?: ReactNode;
  onClose: () => void;
  children: (width: string | undefined) => ReactNode;
}) {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(1);
  const [open, setOpen] = useState(true);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const canPan = zoom > 1;
  const imageWidth = size && size.width > 0 && size.height > 0
    ? `calc(min(${size.width}px, 100cqw - 2rem, (100cqh - 2rem) * ${size.width / size.height}) * ${zoom})`
    : undefined;

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!canPan || event.pointerType !== "mouse" || event.button !== 0 || !(event.target instanceof Element)
      || event.target.closest("button")) {
      return;
    }
    const panel = event.currentTarget;
    drag.current = { x: event.clientX, y: event.clientY, left: panel.scrollLeft, top: panel.scrollTop };
    panel.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current) {
      const { x, y, left, top } = drag.current;
      event.currentTarget.scrollTo(left - (event.clientX - x), top - (event.clientY - y));
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => {
      if (!nextOpen) {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) onClose();
        else setOpen(false);
      }
    }}>
      <DialogContent
        fullscreen
        aria-describedby={undefined}
        onAnimationEnd={(event) => {
          if (!open && event.target === event.currentTarget) onClose();
        }}
        className="surface-stage grid grid-rows-[auto_minmax(0,1fr)] text-white"
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <div className="flex min-h-12 flex-wrap items-center justify-center gap-2 px-10 py-1">
          {tools}
          <Button size="icon-sm" variant="ghost" aria-label={t("prompts.zoomOut")} disabled={zoom === 1}
            onClick={() => setZoom((current) => Math.max(1, current - 0.5))}>
            <Minus className="h-4 w-4" />
          </Button>
          <Button size="sm" variant="ghost" aria-label={t("prompts.fitImage")} onClick={() => setZoom(1)}>
            <Scan className="h-4 w-4" />
            <span className="tabular-mono">{Math.round(zoom * 100)}%</span>
          </Button>
          <Button size="icon-sm" variant="ghost" aria-label={t("prompts.zoomIn")} disabled={!imageWidth || zoom === 4}
            onClick={() => setZoom((current) => Math.min(4, current + 0.5))}>
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        <div
          role="region"
          aria-label={title}
          tabIndex={0}
          className={cn("min-h-0 overflow-auto overscroll-contain [container-type:size]", canPan && "cursor-grab active:cursor-grabbing")}
          onPointerDown={startDrag}
          onPointerMove={move}
          onLostPointerCapture={() => { drag.current = null; }}
        >
          <div className="grid min-h-full w-max min-w-full place-items-center p-4">
            {children(imageWidth)}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
