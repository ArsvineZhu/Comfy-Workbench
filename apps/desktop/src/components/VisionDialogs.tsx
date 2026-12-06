import { ZoomIn } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import type { LoraProject } from "@/api/lora";
import type { AssetSummary } from "@/api/vision";
import { ZoomableMediaDialog } from "@/components/ImageViewer";
import { SafeMediaFrame } from "@/components/SafeImage";
import { WatermarkRegionCanvas } from "@/components/WatermarkRegionCanvas";
import { type SubjectPreviewMode, VisionSubjectCanvas } from "@/components/VisionSubjectCanvas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InfoTip } from "@/components/ui/tooltip";
import { type MessageKey, useI18n } from "@/i18n";
import type { WatermarkRegions } from "@/hooks/useWatermarkRegions";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { formatBytes } from "@/lib/utils";
import "./VisionPreview.css";

const PREVIEW_MODES: Array<{ id: SubjectPreviewMode; labelKey: MessageKey }> = [
  { id: "original", labelKey: "vision.mode.original" },
  { id: "cutout", labelKey: "vision.mode.cutout" },
  { id: "overlay", labelKey: "vision.mode.overlay" },
];

function VisionModeTabs({ mode, maskUrl, onModeChange }: {
  mode: SubjectPreviewMode;
  maskUrl: string | null;
  onModeChange: (mode: SubjectPreviewMode) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="vision-preview__modes">
      {PREVIEW_MODES.map((item) => {
        const disabled = item.id !== "original" && !maskUrl;
        const active = mode === item.id;
        return (
          <button
            key={item.id}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            title={disabled ? t("vision.mode.disabledHint") : undefined}
            onClick={() => onModeChange(item.id)}
            className="vision-preview__mode"
          >
            {t(item.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

interface VisionAssetFrameProps {
  asset: AssetSummary;
  maskUrl: string | null;
  mode: SubjectPreviewMode;
  threshold: number;
  width: string | undefined;
  regions?: WatermarkRegions;
  regionEditing?: boolean;
  regionDisabled?: boolean;
}

function VisionAssetFrame({ asset, maskUrl, mode, threshold, width, regions, regionEditing = false, regionDisabled = false }: VisionAssetFrameProps) {
  const check = nsfwCheckForAsset(asset.sha256);
  const image = <VisionSubjectCanvas imageUrl={resolveBackendUrl(asset.imageUrl)} maskUrl={maskUrl}
    mode={mode} threshold={threshold} alt={asset.sha256} />;
  return (
    <div className="vision-preview__frame" style={{ width, aspectRatio: `${asset.width} / ${asset.height}` }}>
      <SafeMediaFrame
        nsfwKey={check.id}
        check={check}
        knownVerdict={asset.nsfw ?? null}
        presentation="featured"
        className="vision-preview__media"
      >
        {regions ? <WatermarkRegionCanvas rects={regions.rects} candidates={regions.candidates} editing={regionEditing}
          disabled={regionDisabled} onChange={regions.onChange} removeOnImage={false} className="h-full w-full">
          {image}
        </WatermarkRegionCanvas> : image}
      </SafeMediaFrame>
    </div>
  );
}

interface VisionPreviewCardProps {
  asset: AssetSummary;
  maskUrl: string | null;
  mode: SubjectPreviewMode;
  threshold: number;
  onModeChange: (mode: SubjectPreviewMode) => void;
  onZoom: () => void;
  regions: WatermarkRegions;
  regionEditing: boolean;
  regionDisabled: boolean;
}

export function VisionPreviewCard({
  asset,
  maskUrl,
  mode,
  threshold,
  onModeChange,
  onZoom,
  regions,
  regionEditing,
  regionDisabled,
}: VisionPreviewCardProps) {
  const { t } = useI18n();
  const ratio = asset.width / asset.height;
  return (
    <div className="vision-preview">
      <div className="vision-preview__modes-row"><VisionModeTabs mode={mode} maskUrl={maskUrl} onModeChange={onModeChange} /></div>
      <div className="vision-preview__image" style={{ "--vision-width": `${asset.width}px`, "--vision-ratio": ratio } as React.CSSProperties}>
        <VisionAssetFrame asset={asset} maskUrl={maskUrl} mode={mode} threshold={threshold} width="100%"
          regions={regions} regionEditing={regionEditing} regionDisabled={regionDisabled} />
        <div className="vision-preview__actions surface-glass">
          <InfoTip side="bottom" className="vision-preview__info"
            text={t("vision.imageInfo", { width: asset.width, height: asset.height, size: formatBytes(asset.sizeBytes) })} />
          <Button size="icon-sm" variant="ghost" className="vision-preview__zoom" onClick={onZoom} aria-label={t("vision.zoomPreview")}>
            <ZoomIn />
          </Button>
        </div>
      </div>
    </div>
  );
}

interface VisionZoomDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  asset: AssetSummary | null;
  maskUrl: string | null;
  mode: SubjectPreviewMode;
  threshold: number;
  onModeChange: (mode: SubjectPreviewMode) => void;
}

export function VisionZoomDialog({
  open,
  onOpenChange,
  asset,
  maskUrl,
  mode,
  threshold,
  onModeChange,
}: VisionZoomDialogProps) {
  const { t } = useI18n();
  if (!open || !asset) {
    return null;
  }
  return (
    <ZoomableMediaDialog
      key={asset.sha256}
      title={t("vision.zoomTitle")}
      size={asset}
      onClose={() => onOpenChange(false)}
      tools={maskUrl ? <VisionModeTabs mode={mode} maskUrl={maskUrl} onModeChange={onModeChange} /> : undefined}
    >
      {(width) => <VisionAssetFrame asset={asset} maskUrl={maskUrl} mode={mode} threshold={threshold} width={width} />}
    </ZoomableMediaDialog>
  );
}

interface VisionAddToLoraDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: LoraProject[];
  targetProject: string;
  targetGroup: string;
  onChangeProject: (project: string) => void;
  onChangeGroup: (group: string) => void;
  onConfirm: () => void;
}

export function VisionAddToLoraDialog({
  open,
  onOpenChange,
  projects,
  targetProject,
  targetGroup,
  onChangeProject,
  onChangeGroup,
  onConfirm,
}: VisionAddToLoraDialogProps) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm space-y-3">
        <DialogTitle>{t("vision.loraDialog.title")}</DialogTitle>
        <div className="space-y-2 text-xs">
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">{t("vision.loraDialog.project")}</label>
            <Select value={targetProject} onValueChange={onChangeProject}>
              <SelectTrigger>
                <SelectValue placeholder={t("vision.loraDialog.projectPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.name} value={p.name}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] text-[var(--fg-secondary)]">{t("vision.loraDialog.group")}</label>
            <Input value={targetGroup} onChange={(e) => onChangeGroup(e.target.value)} placeholder="default" />
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={!targetProject} onClick={onConfirm}>
            {t("vision.loraDialog.confirmAdd")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
