import { type ReactNode, useEffect, useRef, useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronRight, FolderOpen, ImageIcon, Loader2, Upload, X } from "lucide-react";
import type { ControlValue } from "@/api/history";
import { formatErrorNotice, resolveBackendUrl } from "@/api/http";
import { SafeImage } from "@/components/SafeImage";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { nsfwCheckForAsset, nsfwCheckForStudioMedia } from "@/lib/nsfw";
import { cn } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type { GalleryItem } from "@/studio/contracts/media";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { REFERENCE_GALLERY_LIMIT, useReferenceGallery } from "@/studio/hooks/useReferenceGallery";
import { stageGalleryItem } from "@/studio/lib/media";
import { isControlDisabled } from "@/studio/lib/workflowControls";
import { invalidateStudioMedia } from "@/studio/queryKeys";
import { useI18n } from "@/i18n";

function normalizeInputWidgetPath(raw: string): string {
  return raw.trim().replace(/\s*\[(?:input|output)\]$/i, "");
}

function buildInputThumbUrl(rawPath: string, seq: number): string {
  const clean = normalizeInputWidgetPath(rawPath);
  return resolveBackendUrl(`/api/studio/media/thumb?scope=input&path=${encodeURIComponent(clean)}&w=160&v=${seq}`);
}

interface GalleryPickerPopoverProps {
  onSelect: (widgetValue: string, sha256?: string | null) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
  activeInstanceUrl?: string;
  triggerLabel?: string;
  compact?: boolean;
}

function GalleryPickerPopover({
  onSelect,
  onNotify,
  activeInstanceUrl,
  triggerLabel,
  compact = false,
}: GalleryPickerPopoverProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"output" | "input">("output");
  const { items, loading, loadingRemote, unavailable } = useReferenceGallery(open, scope, activeInstanceUrl);
  const [stagingId, setStagingId] = useState<string | null>(null);

  const handlePick = async (item: GalleryItem) => {
    setStagingId(item.id);
    try {
      const staged = await stageGalleryItem(item);
      void invalidateStudioMedia(queryClient, "input");
      onSelect(staged.widgetValue, staged.sha256 ?? item.localSha256 ?? null);
      setOpen(false);
      onNotify?.(t("studio.imageSelected", { name: item.filename }));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify?.(notice.message, "error", notice.detail);
    } finally {
      setStagingId(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1 rounded text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] transition-colors cursor-pointer",
            compact
              ? "px-1.5 py-0.5 text-[10px] hover:bg-[var(--bg-elevated)]"
              : "px-1.5 py-0.5 text-[10px] text-[var(--geist-blue)] hover:underline",
          )}
          title={t("studio.pickInputImage")}
        >
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span>{triggerLabel ?? t("studio.pickGallery")}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]">
            {(
              [
                ["output", t("studio.sourceOutput")],
                ["input", t("studio.sourceInput")],
              ] as const
            ).map(([nextScope, label]) => (
              <button
                key={nextScope}
                type="button"
                onClick={() => setScope(nextScope)}
                className={cn(
                  "rounded px-2 py-0.5 cursor-pointer transition-colors",
                  scope === nextScope
                    ? "bg-[var(--cta-bg)] text-[var(--cta-fg)] font-medium"
                    : "text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-[10px] text-[var(--fg-muted)]">{t("studio.recent")} {REFERENCE_GALLERY_LIMIT} {t("studio.images")}</span>
        </div>

        {loading || (items.length === 0 && loadingRemote) ? (
          <div className="flex h-32 items-center justify-center text-xs text-[var(--fg-muted)]">
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            {loading ? t("studio.loadingGallery") : t("studio.loadingCloudOutputs")}
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-24 items-center justify-center text-xs text-[var(--fg-muted)]">{unavailable ? t("studio.galleryUnavailable") : t("studio.noUsableImages")}</div>
        ) : (
          <div className="grid max-h-56 grid-cols-4 gap-1.5 overflow-y-auto pr-0.5">
            {items.map((item, index) => {
              const check = nsfwCheckForStudioMedia(item.scope, item.relativePath, item.localSha256, item.remote);
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={stagingId !== null}
                  onClick={() => void handlePick(item)}
                  className="group relative aspect-square overflow-hidden rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] hover:border-[var(--geist-blue)] cursor-pointer"
                  title={item.filename}
                >
                  <SafeImage
                    src={resolveBackendUrl(item.thumbUrl)}
                    nsfwKey={check.id}
                    check={check}
                    knownVerdict={item.nsfw ?? null}
                    showBadge={false}
                    loading={index < 8 ? "eager" : "lazy"}
                    decoding="async"
                    alt={item.filename}
                    className="h-full w-full object-cover"
                  />
                  {stagingId === item.id ? (
                    <span className="absolute inset-0 flex items-center justify-center bg-black/55 text-white">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

interface ImageSlotViewProps {
  field: WorkflowControlField;
  value: string;
  assetSha256?: string;
  activeInstanceUrl?: string;
  headerExtra?: ReactNode;
  disabledHint?: boolean;
  compact?: boolean;
  onChange: (val: string, sha256?: string | null) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

function ImageSlotControl({
  field,
  value,
  assetSha256,
  activeInstanceUrl,
  headerExtra,
  disabledHint = false,
  compact = false,
  onChange,
  onNotify,
}: ImageSlotViewProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [uploadSeq, setUploadSeq] = useState(0);

  const cleanPath = normalizeInputWidgetPath(value);
  const hasImage = Boolean(assetSha256 || cleanPath);
  const thumbSrc = assetSha256
    ? resolveBackendUrl(`/api/assets/${encodeURIComponent(assetSha256)}/thumb?w=160`)
    : cleanPath
      ? buildInputThumbUrl(cleanPath, uploadSeq)
      : "";
  const inputCheck = assetSha256
    ? nsfwCheckForAsset(assetSha256)
    : cleanPath
      ? nsfwCheckForStudioMedia("input", cleanPath)
      : undefined;

  useEffect(() => {
    setImgError(false);
  }, [assetSha256, cleanPath, uploadSeq]);

  const handleUpload = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify?.(t("studio.supportedImageFiles"), "error");
      return;
    }
    setUploading(true);
    try {
      const staged = await studioApi.uploadInputImage(file);
      void invalidateStudioMedia(queryClient, "input");
      setUploadSeq((s) => s + 1);
      onChange(staged.widgetValue, staged.sha256 ?? null);
      onNotify?.(t("studio.uploadedToInput", { field: field.label, name: staged.filename }));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify?.(notice.message, "error", notice.detail);
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleUpload(file);
    }
  };

  const thumbBox = (
    <div
      onClick={() => inputRef.current?.click()}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={cn(
        "relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-[var(--bg-app)] cursor-pointer transition-colors",
        dragOver
          ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)]/35"
          : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
      )}
      title={cleanPath ? t("studio.replaceInputPath", { path: cleanPath }) : hasImage ? t("studio.replaceArchivedInput") : t("studio.dropImageHere")}
    >
      {uploading ? (
        <Loader2 className="h-4 w-4 animate-spin text-[var(--geist-blue)]" />
      ) : thumbSrc && !imgError && inputCheck ? (
        <SafeImage
          src={thumbSrc}
          nsfwKey={inputCheck.id}
          check={inputCheck}
          allowReveal={!compact}
          showBadge={!compact}
          alt={cleanPath || field.label}
          onError={() => setImgError(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex flex-col items-center justify-center gap-0.5 text-[9px] text-[var(--fg-muted)]">
          <ImageIcon className="h-3.5 w-3.5 opacity-60" />
          <span>{t("studio.notUploaded")}</span>
        </div>
      )}

      {hasImage && !uploading ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onChange("", null);
          }}
          aria-label={t("studio.clearField", { field: field.label })}
          className="absolute right-0.5 top-0.5 z-10 rounded-full bg-black/65 p-0.5 text-white/85 hover:bg-black/85 hover:text-white cursor-pointer"
        >
          <X className="h-2.5 w-2.5" />
        </button>
      ) : null}

      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            void handleUpload(f);
          }
          e.target.value = "";
        }}
      />
    </div>
  );

  if (compact) {
    return (
      <div
        className={cn(
          "flex w-[112px] shrink-0 flex-col items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]/70 p-1.5",
          disabledHint && "opacity-65",
        )}
      >
        <div className="flex w-full items-center justify-between gap-1 px-0.5">
          <span className="truncate text-[10px] font-medium text-[var(--fg-secondary)]" title={field.label}>
            {field.label}
          </span>
          {disabledHint ? <span className="shrink-0 text-[9px] text-[var(--fg-muted)]">{t("studio.off")}</span> : null}
        </div>
        {thumbBox}
        <div className="flex w-full items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-[var(--geist-blue)] hover:bg-[var(--bg-elevated)] cursor-pointer"
          >
            <Upload className="h-2.5 w-2.5" />
            {t("studio.upload")}
          </button>
          <GalleryPickerPopover onSelect={onChange} onNotify={onNotify} activeInstanceUrl={activeInstanceUrl} triggerLabel={t("studio.gallery")} compact />
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)]/60 p-2",
        disabledHint && "opacity-75",
      )}
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="truncate text-[11px] font-medium text-[var(--fg-secondary)]" title={field.key}>
          {field.label}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {headerExtra}
          {disabledHint ? (
            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9px] text-[var(--fg-muted)]">
              {t("studio.notEnabled")}
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {thumbBox}
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]" title={cleanPath || t("studio.noInputSelected")}>
            {cleanPath || t("studio.noInputSelected")}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={uploading}
              onClick={() => inputRef.current?.click()}
              className="h-6 px-2 text-[10px]"
            >
              <Upload className="h-3 w-3" />
              {t("studio.upload")}
            </Button>
            <GalleryPickerPopover onSelect={onChange} onNotify={onNotify} activeInstanceUrl={activeInstanceUrl} />
          </div>
        </div>
      </div>
    </div>
  );
}

export function WorkflowImageInputCard(props: Omit<ImageSlotViewProps, "compact">) {
  return <ImageSlotControl {...props} compact={false} />;
}

interface WorkflowImageInputDockProps {
  controls: WorkflowControlField[];
  values: Record<string, ControlValue>;
  inputAssets?: Record<string, string>;
  activeInstanceUrl?: string;
  onPatchImage: (key: string, val: string, sha256?: string | null) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function WorkflowImageInputDock({
  controls,
  values,
  inputAssets,
  activeInstanceUrl,
  onPatchImage,
  onNotify,
}: WorkflowImageInputDockProps) {
  const { t } = useI18n();
  const imageControls = controls.filter((c) => c.kind === "image");
  if (imageControls.length === 0) {
    return null;
  }

  const filledCount = imageControls.filter(
    (c) => Boolean(inputAssets?.[c.key] || normalizeInputWidgetPath(String(values[c.key] ?? c.value))),
  ).length;

  return (
    <Collapsible.Root defaultOpen className="border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-1.5 shrink-0">
      <Collapsible.Trigger
        className="group flex w-full items-center justify-between text-[11px] font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] cursor-pointer"
      >
        <span className="inline-flex items-center gap-1">
          <ChevronRight className="h-3.5 w-3.5 transition-transform duration-150 group-data-[state=open]:rotate-90" />
          <span>{t("studio.referenceImages")}</span>
        </span>
        <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
          {filledCount}/{imageControls.length}
        </span>
      </Collapsible.Trigger>

      <Collapsible.Content className="motion-collapse">
        <div className="mt-1.5 flex items-stretch gap-2 overflow-x-auto pb-1">
          {imageControls.map((field) => (
            <ImageSlotControl
              key={field.key}
              field={field}
              value={String(values[field.key] ?? field.value)}
              assetSha256={inputAssets?.[field.key]}
              activeInstanceUrl={activeInstanceUrl}
              disabledHint={isControlDisabled(field, controls, values)}
              compact
              onChange={(val, sha) => onPatchImage(field.key, val, sha)}
              onNotify={onNotify}
            />
          ))}
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
