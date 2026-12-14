import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { FolderOpen, Image as ImageIcon, Loader2, Upload, X } from "lucide-react";
import type { AssetSummary, ControlField, StudioMediaItem } from "@comfy-workbench/protocol";
import { callOp, mediaUrl } from "../../../infra/ipc";
import { Button, Popover, PopoverContent, PopoverTrigger, SafeImage, SegmentedControl, cn } from "../../../ui";
import { formatWorkbenchErrorMessage, useStudioText } from "../model/studioText";
import { formatControlLabel, readFileAsBase64 } from "../model/workflowBindings";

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
  const { tr } = useStudioText();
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
        ? callOp("assets.list", { limit: 32 }).then((res) =>
            res.items.map(
              (a: AssetSummary): PickerEntry => ({
                key: a.sha256,
                name: `${a.sha256.slice(0, 12)}.png`,
                sha256: a.sha256,
                width: a.width,
                height: a.height,
              }),
            ),
          )
        : callOp("assets.studioMedia.list", { folder: source }).then((res) =>
            res.items
              .filter((m: StudioMediaItem): m is StudioMediaItem & { sha256: string } => Boolean(m.sha256))
              .slice(0, 32)
              .map(
                (m): PickerEntry => ({
                  key: `${m.folder}:${m.relPath}`,
                  name: m.name,
                  sha256: m.sha256,
                  width: m.width,
                  height: m.height,
                }),
              ),
          );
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
        <button
          type="button"
          title={tr("studio.pickInputImage", "Choose an input image from the gallery")}
          className="studio-picker-trigger"
        >
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span>{tr("studio.pickGallery", "Gallery")}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="studio-asset-picker-popover">
        <SegmentedControl
          size="sm"
          value={source}
          onValueChange={setSource}
          options={[
            { value: "assets", label: tr("studio.archivedSource", "Assets") },
            { value: "output", label: tr("studio.sourceOutput", "Outputs") },
            { value: "input", label: tr("studio.sourceInput", "Inputs") },
          ]}
        />
        {loading ? (
          <div className="studio-asset-picker-popover__empty">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{tr("studio.loadingGallery", "Loading gallery…")}</span>
          </div>
        ) : entries.length === 0 ? (
          <div className="studio-asset-picker-popover__empty">
            {tr("studio.noUsableImages", "No images available")}
          </div>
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
  readonly onChange: (filename: string, sha256: string | null) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function WorkflowImageInputCard({
  field,
  value,
  assetSha256,
  provenanceBadge,
  onChange,
  onNotify,
}: WorkflowImageInputCardProps): React.JSX.Element {
  const { tr } = useStudioText();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const label = formatControlLabel(field);
  const cleanValue = value.trim();
  const hasAsset = Boolean(assetSha256 || cleanValue);
  const thumbSrc = assetSha256 ? mediaUrl("thumb", assetSha256) : "";
  const handleFileUpload = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify(tr("studio.supportedImageFiles", "Choose a PNG, JPEG, or WebP image"), "error");
      return;
    }
    setUploading(true);
    try {
      const dataB64 = await readFileAsBase64(file);
      const uploaded = await callOp("assets.upload", {
        dataB64,
        sourceName: file.name,
        originKind: "studioInput",
      });
      const sha = uploaded.summary.sha256;
      const widgetName = file.name || `${sha.slice(0, 12)}.png`;
      onChange(widgetName, sha);
      onNotify(tr("studio.uploadedToInput", "Uploaded to {field}: {name}", { field: label, name: widgetName }));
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
    <div className="studio-image-slot">
      <div className="studio-image-slot__head">
        <span className="studio-image-slot__label" title={field.key}>{label}</span>
        {provenanceBadge}
      </div>
      <div className="studio-image-slot__row">
        <div
          role="button"
          tabIndex={0}
          aria-label={`${tr("studio.upload", "Upload")} ${label}`}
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
            <SafeImage src={thumbSrc} alt={cleanValue || label} className="h-full w-full object-cover" />
          ) : (
            <div className="studio-image-slot__placeholder">
              <ImageIcon className="h-3.5 w-3.5 opacity-60" />
              <span>{tr("studio.notUploaded", "Empty")}</span>
            </div>
          )}
          {hasAsset && !uploading ? (
            <button
              type="button"
              aria-label={tr("studio.clearField", "Clear {field}", { field: label })}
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
            {cleanValue || (assetSha256 ? `${assetSha256.slice(0, 14)}…` : tr("studio.noInputSelected", "No input image selected"))}
          </div>
          <div className="studio-image-slot__buttons">
            <Button size="sm" variant="outline" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-3 w-3" />
              <span>{tr("studio.upload", "Upload")}</span>
            </Button>
            <ReferenceAssetPickerPopover onPick={(name, sha) => onChange(name, sha)} onNotify={onNotify} />
          </div>
        </div>
      </div>
    </div>
  );
}
