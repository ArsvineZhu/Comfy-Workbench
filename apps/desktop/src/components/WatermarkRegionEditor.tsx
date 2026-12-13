import { useEffect, useState } from "react";
import type { AssetNsfwVerdict, WatermarkRegionRect } from "@comfy-workbench/protocol";
import { ImageOff } from "lucide-react";
import { SafeMediaFrame } from "@/components/SafeImage";
import { WatermarkRegionCanvas } from "@/components/WatermarkRegionCanvas";
import { WatermarkRegionControls } from "@/components/WatermarkRegionControls";
import { useWatermarkRegions } from "@/hooks/useWatermarkRegions";
import { useI18n } from "@/i18n";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import "@/styles/components/WatermarkRegionEditor.css";

export function WatermarkRegionEditor({ sha256, imageUrl, alt, rects, disabled, knownVerdict, explicitHint, onChange }: {
  sha256: string;
  imageUrl: string;
  alt: string;
  rects: WatermarkRegionRect[];
  disabled: boolean;
  knownVerdict?: AssetNsfwVerdict | null;
  explicitHint?: boolean;
  onChange: (next: WatermarkRegionRect[]) => void;
}) {
  const { t } = useI18n();
  const regions = useWatermarkRegions({ sha256, draft: rects, onChange });
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const check = nsfwCheckForAsset(sha256);

  useEffect(() => { setImgSize(null); setImgFailed(false); }, [imageUrl]);

  return (
    <div className="watermark-editor space-y-2">
      <SafeMediaFrame nsfwKey={check.id} check={check} knownVerdict={knownVerdict} explicitHint={explicitHint}
        className="rounded-md border border-[var(--border-hairline)]">
        <div className="flex min-h-[280px] items-center justify-center bg-[var(--bg-app)] p-2">
          {imgFailed ? <div className="flex flex-col items-center gap-1.5 py-10 text-xs text-[var(--fg-muted)]">
            <ImageOff className="h-6 w-6" /><span>{t("lora.mask.loadFailed")}</span>
          </div> : (
            <WatermarkRegionCanvas rects={regions.rects} candidates={regions.candidates} editing disabled={disabled}
              onChange={onChange} className="inline-block max-w-full"
              style={imgSize ? { width: `min(100%, calc(var(--watermark-editor-max-height) * ${imgSize.w / imgSize.h}))` } : undefined}>
              <img src={imageUrl} alt={alt} draggable={false}
                onLoad={(event) => setImgSize({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
                onError={() => setImgFailed(true)} className="watermark-editor__image block h-auto w-full pointer-events-none select-none rounded-sm" />
            </WatermarkRegionCanvas>
          )}
        </div>
      </SafeMediaFrame>
      <WatermarkRegionControls regions={regions} disabled={disabled || imgFailed} imageSize={imgSize} />
    </div>
  );
}
