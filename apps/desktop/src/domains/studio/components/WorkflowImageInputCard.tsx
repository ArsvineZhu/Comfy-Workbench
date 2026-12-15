import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { FolderOpen, Image as ImageIcon, Loader2, Upload, X } from "lucide-react";
import type {
  AssetSummary,
  ControlField,
  PromptCollection,
  PromptScene,
  StudioMediaItem,
} from "@comfy-workbench/protocol";
import { callOp, mediaUrl } from "../../../infra/ipc";
import {
  Badge,
  Button,
  Disclosure,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SafeImage,
  SegmentedControl,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  blobToBase64,
  cn,
} from "../../../ui";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";
import {
  formatControlLabel,
  formatControlTooltip,
  resolveControlEffectiveValue,
} from "../model/workflowBindings";

interface PickerEntry {
  readonly key: string;
  readonly name: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

const EMPTY_PICKER_ENTRIES: readonly PickerEntry[] = [];

function ReferenceAssetPickerPopover({
  onPick,
  onNotify,
}: {
  readonly onPick: (filename: string, sha256: string) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}): React.JSX.Element {
  const { t } = useStudioText();
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<"assets" | "output" | "input">("assets");
  const [loaded, setLoaded] = useState<{
    readonly source: "assets" | "output" | "input";
    readonly entries: readonly PickerEntry[];
  } | null>(null);

  const loading = open && loaded?.source !== source;
  const entries = loaded?.source === source ? loaded.entries : EMPTY_PICKER_ENTRIES;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const task =
      source === "assets"
        ? callOp("assets.list", { limit: 32 }).then((res) => {
            const items = Array.isArray(res?.items) ? res.items : [];
            return items.map((a: AssetSummary): PickerEntry => ({
              key: a.sha256,
              name: `${a.sha256.slice(0, 12)}.png`,
              sha256: a.sha256,
              width: a.width,
              height: a.height,
            }));
          })
        : callOp("assets.studioMedia.list", { folder: source }).then((res) => {
            const items = Array.isArray(res?.items) ? res.items : [];
            return items
              .filter((m: StudioMediaItem): m is StudioMediaItem & { sha256: string } =>
                Boolean(m.sha256),
              )
              .slice(0, 32)
              .map((m): PickerEntry => ({
                key: `${m.folder}:${m.relPath}`,
                name: m.name,
                sha256: m.sha256,
                width: m.width,
                height: m.height,
              }));
          });
    void task
      .then((list) => {
        if (!cancelled) setLoaded({ source, entries: list });
      })
      .catch((err) => {
        if (!cancelled) {
          setLoaded({ source, entries: EMPTY_PICKER_ENTRIES });
          onNotify(formatWorkbenchErrorMessage(err), "error");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [onNotify, open, source]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setLoaded(null);
    setOpen(nextOpen);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button type="button" title={t("studio.pickInputImage")} className="studio-picker-trigger">
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span>{t("studio.pickGallery")}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="studio-asset-picker-popover">
        <SegmentedControl
          size="sm"
          value={source}
          onValueChange={setSource}
          options={[
            { value: "assets", label: t("studio.archivedSource") },
            { value: "output", label: t("studio.sourceOutput") },
            { value: "input", label: t("studio.sourceInput") },
          ]}
        />
        {loading ? (
          <div className="studio-asset-picker-popover__empty">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t("studio.loadingGallery")}</span>
          </div>
        ) : entries.length === 0 ? (
          <div className="studio-asset-picker-popover__empty">{t("studio.noUsableImages")}</div>
        ) : (
          <div className="studio-asset-picker-grid">
            {entries.map((item) => (
              <button
                key={item.key}
                type="button"
                title={`${item.name} (${item.width}×${item.height})`}
                onClick={() => {
                  onPick(item.name, item.sha256);
                  setOpen(false);
                }}
                className="studio-asset-picker-tile"
              >
                <SafeImage
                  src={mediaUrl("thumb", item.sha256)}
                  alt={item.name}
                  allowReveal={false}
                  loading="lazy"
                  className="h-full w-full object-cover"
                />
              </button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export interface WorkflowImageInputCardProps {
  readonly field: ControlField;
  readonly value: string;
  readonly assetSha256?: string;
  readonly provenanceBadge?: ReactNode;
  readonly disabledHint?: boolean;
  readonly onChange: (filename: string, sha256: string | null) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function WorkflowImageInputCard({
  field,
  value,
  assetSha256,
  provenanceBadge,
  disabledHint = false,
  onChange,
  onNotify,
}: WorkflowImageInputCardProps): React.JSX.Element {
  const { locale, t } = useStudioText();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const label = formatControlLabel(field, locale);
  const cleanValue = value.trim();
  const hasAsset = Boolean(assetSha256 || cleanValue);
  const thumbSrc = assetSha256 ? mediaUrl("thumb", assetSha256) : "";

  const handleFileUpload = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify(t("studio.supportedImageFiles"), "error");
      return;
    }
    setUploading(true);
    try {
      const dataB64 = await blobToBase64(file);
      const uploaded = await callOp("assets.upload", {
        dataB64,
        sourceName: file.name,
        originKind: "studioInput",
      });
      const sha = uploaded.summary.sha256;
      const widgetName = file.name || `${sha.slice(0, 12)}.png`;
      onChange(widgetName, sha);
      onNotify(t("studio.uploadedToInput", { field: label, name: widgetName }));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const file = event.dataTransfer.files[0];
    if (file) void handleFileUpload(file);
  };

  return (
    <div className={cn("studio-image-slot", disabledHint && "opacity-60")}>
      <div className="studio-image-slot__head">
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <span className="studio-image-slot__label studio-control-label--tip">{label}</span>
          </TooltipTrigger>
          <TooltipContent side="left" className="whitespace-pre-line font-mono text-[11px]">
            {formatControlTooltip(field, locale)}
          </TooltipContent>
        </Tooltip>
        {provenanceBadge}
      </div>
      <div className="studio-image-slot__row">
        <div
          role="button"
          tabIndex={0}
          aria-label={t("studio.uploadFieldAria", { field: label })}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
          className={cn("studio-image-slot__thumb", dragOver && "studio-image-slot__thumb--drag")}
        >
          {uploading ? (
            <Loader2 className="h-4 w-4 animate-spin text-[var(--geist-blue)]" />
          ) : thumbSrc ? (
            <SafeImage
              src={thumbSrc}
              alt={cleanValue || label}
              allowReveal={false}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="studio-image-slot__placeholder">
              <ImageIcon className="h-3.5 w-3.5 opacity-60" />
              <span>{t("studio.notUploaded")}</span>
            </div>
          )}
          {hasAsset && !uploading ? (
            <button
              type="button"
              aria-label={t("studio.clearField", { field: label })}
              onClick={(e) => {
                e.stopPropagation();
                onChange("", null);
              }}
              className="studio-image-slot__clear"
            >
              <X className="h-2.5 w-2.5" />
            </button>
          ) : null}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFileUpload(f);
              e.target.value = "";
            }}
          />
        </div>
        <div className="studio-image-slot__meta">
          <div className="studio-image-slot__path" title={cleanValue || assetSha256}>
            {cleanValue ||
              (assetSha256 ? `${assetSha256.slice(0, 14)}…` : t("studio.noInputSelected"))}
          </div>
          <div className="studio-image-slot__buttons">
            <Button
              size="sm"
              variant="outline"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3 w-3" />
              <span>{t("studio.upload")}</span>
            </Button>
            <ReferenceAssetPickerPopover
              onPick={(name, sha) => onChange(name, sha)}
              onNotify={onNotify}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export interface WorkflowImageInputDockProps {
  readonly controls: readonly ControlField[];
  readonly effectiveControls: Record<string, unknown>;
  readonly inputAssets: Record<string, string>;
  readonly collection: PromptCollection | null;
  readonly scene: PromptScene | null;
  readonly onPatchImage: (key: string, filename: string, sha256: string | null) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function WorkflowImageInputDock({
  controls,
  effectiveControls,
  inputAssets,
  collection,
  scene,
  onPatchImage,
  onNotify,
}: WorkflowImageInputDockProps): React.JSX.Element | null {
  const { t } = useStudioText();
  const imageFields = controls.filter((c) => c.kind === "image");
  if (imageFields.length === 0) return null;

  const filledCount = imageFields.filter((field) => {
    const val = String(
      resolveControlEffectiveValue(field, effectiveControls, collection, scene) ?? "",
    ).trim();
    const sha =
      inputAssets[field.key] ?? (field.bindingKey ? inputAssets[field.bindingKey] : undefined);
    return Boolean(val || sha);
  }).length;

  return (
    <div className="studio-stage__image-dock">
      <Disclosure
        defaultOpen={filledCount > 0}
        title={t("studio.referenceImages")}
        badge={
          <Badge variant={filledCount > 0 ? "blue" : "outline"} className="font-mono">
            {filledCount}/{imageFields.length}
          </Badge>
        }
      >
        <div className="studio-stage__image-dock-grid">
          {imageFields.map((field) => {
            const val = String(
              resolveControlEffectiveValue(field, effectiveControls, collection, scene) ?? "",
            );
            const sha =
              inputAssets[field.key] ??
              (field.bindingKey ? inputAssets[field.bindingKey] : undefined);
            return (
              <WorkflowImageInputCard
                key={field.key}
                field={field}
                value={val}
                assetSha256={sha}
                onChange={(filename, nextSha) => onPatchImage(field.key, filename, nextSha)}
                onNotify={onNotify}
              />
            );
          })}
        </div>
      </Disclosure>
    </div>
  );
}
