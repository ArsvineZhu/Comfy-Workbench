import { type ReactNode, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FolderOpen, ImageIcon, Loader2, Upload, X } from "lucide-react";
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
import { stageGalleryItem } from "@/studio/lib/media";
import { isControlDisabled } from "@/studio/lib/workflowControls";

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
  triggerLabel?: string;
  compact?: boolean;
}

function GalleryPickerPopover({
  onSelect,
  onNotify,
  triggerLabel = "从图库选",
  compact = false,
}: GalleryPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"output" | "input">("output");
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [stagingId, setStagingId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    studioApi
      .listGalleryImages(scope, "", 0, 24)
      .then((res) => {
        if (!cancelled) {
          setItems(res.items);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          const notice = formatErrorNotice(err);
          onNotify?.(notice.message, "error", notice.detail);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [onNotify, open, scope]);

  const handlePick = async (item: GalleryItem) => {
    setStagingId(item.id);
    try {
      const staged = await stageGalleryItem(item);
      onSelect(staged.widgetValue, staged.sha256 ?? item.localSha256 ?? null);
      setOpen(false);
      onNotify?.(`已选用图片: ${item.filename}`);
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
          title="从图库选择输入图"
        >
          <FolderOpen className="h-3 w-3 shrink-0" />
          <span>{triggerLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]">
            {(
              [
                ["output", "输出"],
                ["input", "输入"],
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
          <span className="text-[10px] text-[var(--fg-muted)]">最近 24 张</span>
        </div>

        {loading ? (
          <div className="flex h-32 items-center justify-center text-xs text-[var(--fg-muted)]">
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            加载图库…
          </div>
        ) : items.length === 0 ? (
          <div className="flex h-24 items-center justify-center text-xs text-[var(--fg-muted)]">暂无可用图片</div>
        ) : (
          <div className="grid max-h-56 grid-cols-4 gap-1.5 overflow-y-auto pr-0.5">
            {items.map((item) => {
              const check = nsfwCheckForStudioMedia(item.scope, item.relativePath, item.localSha256);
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
                    loading="lazy"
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
  headerExtra,
  disabledHint = false,
  compact = false,
  onChange,
  onNotify,
}: ImageSlotViewProps) {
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
      onNotify?.("请拖入 PNG / JPEG / WebP 图片文件", "error");
      return;
    }
    setUploading(true);
    try {
      const staged = await studioApi.uploadInputImage(file);
      setUploadSeq((s) => s + 1);
      onChange(staged.widgetValue, staged.sha256 ?? null);
      onNotify?.(`已上传到「${field.label}」: ${staged.filename}`);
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
      title={cleanPath ? `${cleanPath} · 点击或拖拽替换` : hasImage ? "已归档参考图 · 点击或拖拽替换" : "点击或拖拽图片上传"}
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
          <span>未上传</span>
        </div>
      )}

      {hasImage && !uploading ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onChange("", null);
          }}
          aria-label={`清空 ${field.label}`}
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
          {disabledHint ? <span className="shrink-0 text-[9px] text-[var(--fg-muted)]">关</span> : null}
        </div>
        {thumbBox}
        <div className="flex w-full items-center justify-between gap-1">
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-[var(--geist-blue)] hover:bg-[var(--bg-elevated)] cursor-pointer"
          >
            <Upload className="h-2.5 w-2.5" />
            传图
          </button>
          <GalleryPickerPopover onSelect={onChange} onNotify={onNotify} triggerLabel="图库" compact />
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
              未启用
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {thumbBox}
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="truncate font-mono text-[10px] text-[var(--fg-muted)]" title={cleanPath || "未选择输入图"}>
            {cleanPath || "未选择输入图"}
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
              上传
            </Button>
            <GalleryPickerPopover onSelect={onChange} onNotify={onNotify} />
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
  onPatchImage: (key: string, val: string, sha256?: string | null) => void;
  onNotify?: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

export function WorkflowImageInputDock({
  controls,
  values,
  inputAssets,
  onPatchImage,
  onNotify,
}: WorkflowImageInputDockProps) {
  const [open, setOpen] = useState(true);
  const imageControls = controls.filter((c) => c.kind === "image");
  if (imageControls.length === 0) {
    return null;
  }

  const filledCount = imageControls.filter(
    (c) => Boolean(inputAssets?.[c.key] || normalizeInputWidgetPath(String(values[c.key] ?? c.value))),
  ).length;

  return (
    <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-1.5 shrink-0">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center justify-between text-[11px] font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] cursor-pointer"
      >
        <span className="inline-flex items-center gap-1">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <span>参考图输入</span>
        </span>
        <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
          {filledCount}/{imageControls.length}
        </span>
      </button>

      {open ? (
        <div className="mt-1.5 flex items-stretch gap-2 overflow-x-auto pb-1">
          {imageControls.map((field) => (
            <ImageSlotControl
              key={field.key}
              field={field}
              value={String(values[field.key] ?? field.value)}
              assetSha256={inputAssets?.[field.key]}
              disabledHint={isControlDisabled(field, controls, values)}
              compact
              onChange={(val, sha) => onPatchImage(field.key, val, sha)}
              onNotify={onNotify}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
