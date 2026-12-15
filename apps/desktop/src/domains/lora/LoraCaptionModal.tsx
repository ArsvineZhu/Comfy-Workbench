import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  EyeOff,
  Maximize2,
  Plus,
  RotateCcw,
  Save,
  ScanSearch,
  Trash2,
  X,
} from "lucide-react";
import type { LoraProjectItemView, QuickTagGroup, WatermarkRect } from "@comfy-workbench/protocol";
import { useAppearance } from "../../infra/appearance";
import { useI18n } from "../../infra/i18n";
import { mediaUrl } from "../../infra/ipc";
import { useOpMutation, useOpQuery, useUiTuning } from "../../infra/query";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ImageLightbox,
  Input,
  SafeMediaFrame,
  TagChip,
  rectFromDrag,
  toNormalizedPoint,
  type DragPointBox,
} from "../../ui";
import { DEFAULT_QUICK_TAG_GROUPS, itemDisplayCaption, splitCaptionTags } from "./loraTypes";

export interface LoraCaptionModalProps {
  readonly item: LoraProjectItemView | null;
  readonly index: number;
  readonly total: number;
  readonly quickGroups?: readonly QuickTagGroup[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onNavigate: (delta: -1 | 1) => void;
  readonly onSave: (input: {
    sha256: string;
    captionOverride?: string;
    excluded?: boolean;
    groupFolder?: string;
    maskRects?: WatermarkRect[];
  }) => Promise<void>;
  readonly onCopyText?: (text: string) => void;
}

export function LoraCaptionModal({
  item,
  index,
  total,
  quickGroups,
  busy,
  onClose,
  onNavigate,
  onSave,
  onCopyText,
}: LoraCaptionModalProps) {
  const { t } = useI18n();
  const { showTagTranslations } = useAppearance();
  const uiTuning = useUiTuning();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [captionText, setCaptionText] = useState(() => (item ? itemDisplayCaption(item) : ""));
  const [groupFolder, setGroupFolder] = useState(() => item?.groupFolder || "default");
  const [excluded, setExcluded] = useState(() => Boolean(item?.excluded));
  const [maskRects, setMaskRects] = useState<WatermarkRect[]>(() => [...(item?.maskRects ?? [])]);
  const [dictNeedle, setDictNeedle] = useState("");
  const [zoomOpen, setZoomOpen] = useState(false);
  const [dragBox, setDragBox] = useState<DragPointBox | null>(null);

  const activeTags = splitCaptionTags(captionText);

  const lookupQuery = useOpQuery(
    "dictionary.lookup",
    { tags: activeTags.slice(0, 120) },
    { enabled: Boolean(item) && activeTags.length > 0 },
  );

  const dictQuery = useOpQuery(
    "dictionary.search",
    { query: dictNeedle.trim(), limit: uiTuning.loraFlatChipLimit },
    { enabled: dictNeedle.trim().length >= 2 },
  );

  const detectWmMut = useOpMutation("vision.watermarks.detect");

  useEffect(() => {
    if (!item) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void onSave({
          sha256: item.sha256,
          captionOverride: captionText.trim(),
          excluded,
          groupFolder: groupFolder.trim() || "default",
          maskRects,
        });
      } else if (e.altKey && e.key === "ArrowLeft" && index > 0) {
        e.preventDefault();
        onNavigate(-1);
      } else if (e.altKey && e.key === "ArrowRight" && index + 1 < total) {
        e.preventDefault();
        onNavigate(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [captionText, excluded, groupFolder, index, item, maskRects, onNavigate, onSave, total]);

  if (!item) return null;

  const savePayload = () =>
    onSave({
      sha256: item.sha256,
      captionOverride: captionText.trim(),
      excluded,
      groupFolder: groupFolder.trim() || "default",
      maskRects,
    });

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toNormalizedPoint(surfaceRef.current, e.clientX, e.clientY);
    setDragBox({ sx: pt.x, sy: pt.y, cx: pt.x, cy: pt.y });
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragBox) return;
    const pt = toNormalizedPoint(surfaceRef.current, e.clientX, e.clientY);
    setDragBox((prev) => (prev ? { ...prev, cx: pt.x, cy: pt.y } : null));
  };

  const handlePointerUp = () => {
    if (!dragBox) return;
    const rect = rectFromDrag(dragBox);
    setDragBox(null);
    if (rect.w >= 0.015 && rect.h >= 0.015)
      setMaskRects((prev) => [...prev, { ...rect, label: "mask" }]);
  };

  const handlePointerCancel = () => {
    setDragBox(null);
  };

  const toggleTag = (tag: string) => {
    const exists = activeTags.some((x) => x.toLowerCase() === tag.toLowerCase());
    const next = exists
      ? activeTags.filter((x) => x.toLowerCase() !== tag.toLowerCase())
      : [...activeTags, tag];
    setCaptionText(next.join(", "));
  };

  const groups = quickGroups && quickGroups.length > 0 ? quickGroups : DEFAULT_QUICK_TAG_GROUPS;
  const quickTagCandidates = groups
    .flatMap((g) =>
      g.tags.slice(0, uiTuning.loraGroupChipLimit).map((tg) => ({ group: g.name, tg })),
    )
    .slice(0, uiTuning.loraFlatChipLimit);

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <DialogTitle className="flex items-center gap-2 text-sm">
                <span>{t("lora.editor.title")}</span>
                <Badge variant="outline">
                  {t("lora.editor.indexBadge", { index: index + 1, total })}
                </Badge>
                <span className="font-mono text-xs text-[var(--fg-muted)]">
                  {item.sha256.slice(0, 12)} · {item.width}×{item.height}
                </span>
              </DialogTitle>
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={index <= 0}
                  onClick={() => onNavigate(-1)}
                  aria-label={t("lora.editor.prev")}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={index + 1 >= total}
                  onClick={() => onNavigate(1)}
                  aria-label={t("lora.editor.next")}
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </DialogHeader>

          <div className="grid grid-cols-1 gap-4 text-xs md:grid-cols-2">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <Badge variant="amber">
                  {t("lora.mask.countBadge", { count: maskRects.length })}
                </Badge>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={detectWmMut.isPending}
                    onClick={() =>
                      void detectWmMut
                        .mutateAsync({ sha256: item.sha256, preferGpu: true })
                        .then((out) => {
                          const detected = [...out.confirmed, ...out.candidates];
                          if (detected.length > 0) setMaskRects(detected);
                        })
                    }
                  >
                    <ScanSearch className="h-3.5 w-3.5" />
                    <span>{t("vision.watermark.detect")}</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={maskRects.length === 0}
                    onClick={() => setMaskRects([])}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t("lora.mask.clear")}</span>
                  </Button>
                </div>
              </div>

              <SafeMediaFrame
                sha256={item.sha256}
                safety={item.safety}
                allowReveal
                allowOverride
                presentation="featured"
                className="flex justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-stage)] p-2"
                topRightActions={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("vision.zoomPreview")}
                    title={t("vision.zoomPreview")}
                    onClick={() => setZoomOpen(true)}
                  >
                    <Maximize2 className="h-3.5 w-3.5" />
                  </Button>
                }
              >
                <div
                  ref={surfaceRef}
                  className="relative inline-block cursor-crosshair select-none touch-none"
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerCancel}
                  onLostPointerCapture={handlePointerCancel}
                >
                  <img
                    src={mediaUrl("original", item.sha256)}
                    alt={item.sha256.slice(0, 10)}
                    draggable={false}
                    className="block max-h-[300px] w-auto"
                  />
                  {maskRects.map((r, idx) => (
                    <div
                      key={`m-${idx}-${r.x}-${r.y}`}
                      className="absolute border-2 border-[var(--geist-red)] bg-[rgba(239,68,68,0.22)]"
                      style={{
                        left: `${r.x * 100}%`,
                        top: `${r.y * 100}%`,
                        width: `${r.w * 100}%`,
                        height: `${r.h * 100}%`,
                      }}
                    >
                      <button
                        type="button"
                        aria-label={t("common.delete")}
                        className="absolute -top-2 -right-2 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--geist-red)] text-white"
                        onClick={() => setMaskRects((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  ))}
                  {dragBox
                    ? (() => {
                        const d = rectFromDrag(dragBox);
                        return (
                          <div
                            className="absolute border-2 border-[var(--geist-blue)] bg-[rgba(59,130,246,0.2)]"
                            style={{
                              left: `${d.x * 100}%`,
                              top: `${d.y * 100}%`,
                              width: `${d.w * 100}%`,
                              height: `${d.h * 100}%`,
                            }}
                          />
                        );
                      })()
                    : null}
                </div>
              </SafeMediaFrame>
              <p className="text-[11px] text-[var(--fg-muted)]">{t("lora.mask.hint")}</p>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <Input
                  value={groupFolder}
                  onChange={(e) => setGroupFolder(e.currentTarget.value)}
                  aria-label={t("lora.gallery.groupPlaceholder")}
                  className="w-36 font-mono"
                />
                <div className="flex items-center gap-1.5">
                  {onCopyText ? (
                    <Button size="sm" variant="outline" onClick={() => onCopyText(captionText)}>
                      <Copy className="h-3.5 w-3.5" />
                      <span>{t("common.copy")}</span>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant={excluded ? "destructive" : "outline"}
                    onClick={() => setExcluded((prev) => !prev)}
                  >
                    <EyeOff className="h-3.5 w-3.5" />
                    <span>{excluded ? t("lora.gallery.excluded") : t("lora.gallery.auto")}</span>
                  </Button>
                </div>
              </div>

              <div className="flex max-h-28 flex-wrap gap-1 overflow-y-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
                {activeTags.length === 0 ? (
                  <span className="text-[11px] text-[var(--fg-muted)]">
                    {t("lora.editor.noTags")}
                  </span>
                ) : (
                  activeTags.map((tg) => {
                    const zh = lookupQuery.data?.entries?.[tg]?.zh;
                    return (
                      <TagChip
                        key={tg}
                        label={tg}
                        zh={zh}
                        onLabelClick={() => toggleTag(tg)}
                        trailing={
                          <button
                            type="button"
                            className="ui-tag-chip__remove"
                            aria-label={t("lora.editor.removeTagTip")}
                            onClick={() => toggleTag(tg)}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        }
                      />
                    );
                  })
                )}
              </div>

              <div className="flex flex-wrap gap-1">
                {quickTagCandidates.map(({ group, tg }) => {
                  const active = activeTags.some((x) => x.toLowerCase() === tg.toLowerCase());
                  return (
                    <Button
                      key={`${group}-${tg}`}
                      size="sm"
                      variant={active ? "secondary" : "ghost"}
                      onClick={() => toggleTag(tg)}
                    >
                      <span className="font-mono">{tg}</span>
                    </Button>
                  );
                })}
              </div>

              <div className="space-y-1">
                <Input
                  value={dictNeedle}
                  onChange={(e) => setDictNeedle(e.currentTarget.value)}
                  placeholder={t("lora.dictSearchPlaceholder")}
                  aria-label={t("lora.dictSearchPlaceholder")}
                />
                {dictQuery.data && dictQuery.data.items.length > 0 ? (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {dictQuery.data.items.map((entry) => (
                      <Button
                        key={entry.tag}
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          if (
                            !activeTags.some((x) => x.toLowerCase() === entry.tag.toLowerCase())
                          ) {
                            setCaptionText([...activeTags, entry.tag].join(", "));
                          }
                          setDictNeedle("");
                        }}
                      >
                        <Plus className="h-3 w-3" />
                        <span className="font-mono">{entry.tag}</span>
                        {entry.zh && showTagTranslations ? (
                          <span className="text-[var(--fg-muted)]">{entry.zh}</span>
                        ) : null}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--fg-secondary)]">
                    {t("lora.editor.fullCaptionLabel")}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setCaptionText(item.effectiveTags.join(", "))}
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>{t("lora.editor.revertAuto")}</span>
                  </Button>
                </div>
                <textarea
                  rows={3}
                  value={captionText}
                  onChange={(e) => setCaptionText(e.currentTarget.value)}
                  aria-label={t("lora.editor.fullCaptionLabel")}
                  className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2 font-mono text-xs text-[var(--fg-primary)]"
                />
              </div>
            </div>
          </div>

          <DialogFooter>
            <span className="mr-auto text-[11px] text-[var(--fg-muted)]">
              {t("lora.editor.shortcut")}
            </span>
            <Button variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void savePayload().then(() => index + 1 < total && onNavigate(1))}
            >
              <span>{t("lora.editor.saveNext")}</span>
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void savePayload().then(onClose)}
            >
              <Save className="h-3.5 w-3.5" />
              <span>{t("lora.editor.saveClose")}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ImageLightbox
        open={zoomOpen}
        onOpenChange={setZoomOpen}
        src={mediaUrl("original", item.sha256)}
        alt={item.sha256.slice(0, 10)}
        title={item.sha256.slice(0, 12)}
        subtitle={`${item.width}×${item.height}`}
        sha256={item.sha256}
        safety={item.safety}
      />
    </>
  );
}
