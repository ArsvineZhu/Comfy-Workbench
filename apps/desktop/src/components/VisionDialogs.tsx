import { ZoomIn } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import type { LoraProject } from "@/api/lora";
import type { AssetSummary } from "@/api/vision";
import { ZoomableMediaDialog } from "@/components/ImageViewer";
import { SafeMediaFrame } from "@/components/SafeImage";
import { type SubjectPreviewMode, VisionSubjectCanvas } from "@/components/VisionSubjectCanvas";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { type MessageKey, useI18n } from "@/i18n";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { cn, formatBytes } from "@/lib/utils";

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
    <div className="inline-flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5">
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
            className={cn(
              "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed",
              active ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]" : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
            )}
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
}

function VisionAssetFrame({ asset, maskUrl, mode, threshold, width }: VisionAssetFrameProps) {
  const check = nsfwCheckForAsset(asset.sha256);
  return (
    <div className="mx-auto" style={{ width, aspectRatio: `${asset.width} / ${asset.height}` }}>
      <SafeMediaFrame
        nsfwKey={check.id}
        check={check}
        knownVerdict={asset.nsfw ?? null}
        className="h-full w-full rounded-lg border border-[var(--border-hairline)]"
      >
        <VisionSubjectCanvas imageUrl={resolveBackendUrl(asset.imageUrl)} maskUrl={maskUrl}
          mode={mode} threshold={threshold} alt={asset.sha256} />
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
}

export function VisionPreviewCard({
  asset,
  maskUrl,
  mode,
  threshold,
  onModeChange,
  onZoom,
}: VisionPreviewCardProps) {
  const { t } = useI18n();
  const ratio = asset.width / asset.height;
  const width = `min(100cqw - 1.625rem, ${asset.width}px, min(62dvh, 38rem) * ${ratio})`;
  return (
    <div className="@container">
      <div className="mx-auto w-fit max-w-full space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <VisionModeTabs mode={mode} maskUrl={maskUrl} onModeChange={onModeChange} />
          <div className="flex items-center gap-2 text-[11px] tabular-mono text-[var(--fg-secondary)]">
            <span>{asset.width}×{asset.height} · {formatBytes(asset.sizeBytes)}</span>
            <Button size="icon-sm" variant="outline" onClick={onZoom} aria-label={t("vision.zoomPreview")}>
              <ZoomIn className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        <VisionAssetFrame asset={asset} maskUrl={maskUrl} mode={mode} threshold={threshold} width={width} />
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
