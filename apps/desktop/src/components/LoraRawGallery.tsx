import { useEffect, useMemo, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  CheckSquare,
  FolderInput,
  ImageOff,
  ImagePlus,
  Minus,
  Plus,
  Square,
  Trash2,
} from "lucide-react";
import type { LoraProjectItemDto } from "@comfy-workbench/protocol";
import { resolveBackendUrl } from "@/api/http";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { nsfwCheckForAsset } from "@/lib/nsfw";
import { isExplicitRating } from "@/lib/tagGroups";
import { loraItemLabel } from "@/lib/utils";
import { splitTags } from "@/lib/tagNormalize";
import { cn } from "@/lib/utils";

export type GalleryFilter = "all" | "auto" | "masked" | "review" | "excluded";

interface LoraRawGalleryProps {
  items: LoraProjectItemDto[];
  filter: GalleryFilter;
  importGroup: string;
  busy: boolean;
  onFilterChange: (next: GalleryFilter) => void;
  onChangeImportGroup: (group: string) => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onToggleExclude: (sha256: string, excluded: boolean) => void;
  onDeleteItems: (items: LoraProjectItemDto[]) => Promise<void>;
  onBatchUpdateTags: (sha256s: string[], addTags: string[], removeTags: string[]) => Promise<void>;
  onSelectItem: (item: LoraProjectItemDto, visibleItems: LoraProjectItemDto[]) => void;
}

export function LoraRawGallery({
  items,
  filter,
  importGroup,
  busy,
  onFilterChange,
  onChangeImportGroup,
  onPickFiles,
  onPickFolder,
  onToggleExclude,
  onDeleteItems,
  onBatchUpdateTags,
  onSelectItem,
}: LoraRawGalleryProps) {
  const { t } = useI18n();
  const [selectMode, setSelectMode] = useState(false);
  const [selectedShas, setSelectedShas] = useState<string[]>([]);
  const [batchTagInput, setBatchTagInput] = useState("");
  const [pendingDelete, setPendingDelete] = useState<LoraProjectItemDto[] | null>(null);
  const [failedShas, setFailedShas] = useState<Set<string>>(() => new Set());

  const parsedBatchTags = useMemo(() => splitTags(batchTagInput, true), [batchTagInput]);

  const applyBatchTags = async (mode: "add" | "remove") => {
    if (selectedItems.length === 0 || parsedBatchTags.length === 0) {
      return;
    }
    const targetShas = selectedItems.map((item) => item.sha256);
    await onBatchUpdateTags(
      targetShas,
      mode === "add" ? parsedBatchTags : [],
      mode === "remove" ? parsedBatchTags : [],
    );
    setBatchTagInput("");
  };

  useEffect(() => {
    setFailedShas(new Set());
    const valid = new Set(items.map((item) => item.sha256));
    setSelectedShas((prev) => prev.filter((sha) => valid.has(sha)));
  }, [items]);

  const counts = useMemo(
    () => ({
      all: items.length,
      auto: items.filter((i) => !i.excluded && i.captionOverride === undefined).length,
      masked: items.filter((i) => i.maskRects.length > 0).length,
      review: items.filter((i) => i.watermarkCandidates > 0).length,
      excluded: items.filter((i) => i.excluded).length,
    }),
    [items],
  );

  const visibleItems = useMemo(() => {
    if (filter === "auto") {
      return items.filter((i) => !i.excluded && i.captionOverride === undefined);
    }
    if (filter === "masked") {
      return items.filter((i) => i.maskRects.length > 0);
    }
    if (filter === "review") {
      return items.filter((i) => i.watermarkCandidates > 0);
    }
    if (filter === "excluded") {
      return items.filter((i) => i.excluded);
    }
    return items;
  }, [items, filter]);

  const itemMetaBySha = useMemo(() => {
    const map = new Map<string, { label: string; tagCount: number; check: ReturnType<typeof nsfwCheckForAsset> }>();
    for (const item of items) {
      map.set(item.sha256, {
        label: loraItemLabel(item),
        tagCount: splitTags(item.effectiveCaption).length,
        check: nsfwCheckForAsset(item.sha256),
      });
    }
    return map;
  }, [items]);

  const selectedSet = useMemo(() => new Set(selectedShas), [selectedShas]);
  const selectedItems = useMemo(() => items.filter((item) => selectedSet.has(item.sha256)), [items, selectedSet]);

  const toggleSelect = (sha: string) => {
    setSelectedShas((prev) => (prev.includes(sha) ? prev.filter((s) => s !== sha) : [...prev, sha]));
  };

  const filterOptions: Array<{ id: GalleryFilter; label: string; count: number }> = [
    { id: "all", label: t("lora.gallery.all"), count: counts.all },
    { id: "auto", label: t("lora.gallery.auto"), count: counts.auto },
    { id: "masked", label: t("lora.gallery.masked"), count: counts.masked },
    { id: "review", label: t("lora.mask.reviewFilter"), count: counts.review },
    { id: "excluded", label: t("lora.gallery.excluded"), count: counts.excluded },
  ];

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{t("lora.gallery.title")}</CardTitle>
          <div className="flex flex-wrap items-center gap-1">
            {filterOptions.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => onFilterChange(opt.id)}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-[11px] transition-colors cursor-pointer",
                  filter === opt.id
                    ? "border-[var(--geist-blue)] bg-[var(--geist-blue-soft)] text-[var(--geist-blue)]"
                    : "border-[var(--border-hairline)] bg-[var(--bg-app)] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]",
                )}
              >
                {opt.label} {opt.count}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {selectMode ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || visibleItems.length === 0}
                onClick={() => setSelectedShas(visibleItems.map((i) => i.sha256))}
              >
                {t("lora.gallery.selectAll")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || selectedShas.length === 0}
                onClick={() => setSelectedShas([])}
              >
                {t("lora.gallery.clearSelect")}
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy || selectedItems.length === 0}
                onClick={() => setPendingDelete(selectedItems)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t("lora.gallery.removeSelected", { count: selectedItems.length })}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setSelectMode(false);
                  setSelectedShas([]);
                }}
              >
                {t("lora.gallery.doneSelect")}
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || items.length === 0}
                onClick={() => setSelectMode(true)}
              >
                <CheckSquare className="h-3.5 w-3.5" />
                {t("lora.gallery.batchManage")}
              </Button>
              <Input
                value={importGroup}
                onChange={(e) => onChangeImportGroup(e.target.value)}
                placeholder={t("lora.gallery.groupPlaceholder")}
                className="h-7 w-28 text-[11px]"
              />
              <Button size="sm" variant="secondary" disabled={busy} onClick={onPickFiles}>
                <ImagePlus className="h-3.5 w-3.5" />
                {t("lora.gallery.importFiles")}
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={onPickFolder}>
                <FolderInput className="h-3.5 w-3.5" />
                {t("lora.gallery.importFolder")}
              </Button>
            </>
          )}
        </div>
      </CardHeader>

      <CardContent className="pt-3 space-y-2.5">
        {selectMode && selectedItems.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2">
            <Badge variant="outline">{t("lora.gallery.batchSelectedBadge", { count: selectedItems.length })}</Badge>
            <Input
              value={batchTagInput}
              disabled={busy}
              onChange={(e) => setBatchTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void applyBatchTags("add");
                }
              }}
              placeholder={t("lora.gallery.batchTagsPlaceholder")}
              className="h-7 min-w-[200px] flex-1 text-[11px]"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || parsedBatchTags.length === 0}
              onClick={() => void applyBatchTags("add")}
            >
              <Plus className="h-3.5 w-3.5" />
              {t("lora.gallery.batchAddTags")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || parsedBatchTags.length === 0}
              onClick={() => void applyBatchTags("remove")}
            >
              <Minus className="h-3.5 w-3.5" />
              {t("lora.gallery.batchRemoveTags")}
            </Button>
          </div>
        ) : null}

        {visibleItems.length === 0 ? (
          <div className="py-8 text-center text-xs text-[var(--fg-muted)]">
            {items.length === 0 ? t("lora.gallery.emptyDir") : t("lora.gallery.emptyFilter")}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7">
            {visibleItems.map((item) => {
              const selected = selectedSet.has(item.sha256);
              const imgFailed = failedShas.has(item.sha256);
              const maskCount = item.maskRects.length;
              const meta = itemMetaBySha.get(item.sha256);
              const itemCheck = meta?.check ?? nsfwCheckForAsset(item.sha256);
              const itemUrl = item.thumbUrl ?? item.mediaUrl;
              const label = meta?.label ?? loraItemLabel(item);
              const tagCount = meta?.tagCount ?? 0;
              return (
                <div
                  key={item.sha256}
                  role="button"
                  tabIndex={0}
                  onClick={() => (selectMode ? toggleSelect(item.sha256) : onSelectItem(item, visibleItems))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (selectMode) {
                        toggleSelect(item.sha256);
                      } else {
                        onSelectItem(item, visibleItems);
                      }
                    }
                  }}
                  className={cn(
                    "cv-auto-card group overflow-hidden rounded-md border bg-[var(--bg-app)] transition-colors cursor-pointer",
                    selected
                      ? "border-[var(--geist-blue)] ring-1 ring-[var(--geist-blue)]"
                      : item.excluded
                        ? "border-[var(--geist-amber)]/45 opacity-60"
                        : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
                  )}
                >
                  <div className="relative h-28 w-full overflow-hidden bg-[var(--bg-surface)]">
                    {imgFailed || !itemUrl ? (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-[10px] text-[var(--fg-muted)]">
                        <ImageOff className="h-5 w-5" />
                        <span>{t("lora.gallery.missingImg")}</span>
                      </div>
                    ) : (
                      <SafeImage
                        src={resolveBackendUrl(itemUrl)}
                        nsfwKey={itemCheck.id}
                        check={itemCheck}
                        explicitHint={isExplicitRating(item.rating)}
                        allowReveal
                        loading="lazy"
                        alt={label}
                        onError={() =>
                          setFailedShas((prev) => {
                            const next = new Set(prev);
                            next.add(item.sha256);
                            return next;
                          })
                        }
                        className="h-full w-full object-cover"
                      />
                    )}
                    {selectMode ? (
                      <span className="absolute left-1.5 top-1.5 rounded bg-black/75 p-1 text-white">
                        {selected ? (
                          <Check className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
                        ) : (
                          <Square className="h-3.5 w-3.5 text-[var(--fg-muted)]" />
                        )}
                      </span>
                    ) : (
                      <div className="absolute right-1.5 top-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleExclude(item.sha256, !item.excluded);
                          }}
                          className="rounded bg-black/75 p-1 text-white cursor-pointer"
                          title={item.excluded ? t("lora.gallery.restore") : t("lora.gallery.exclude")}
                        >
                          {item.excluded ? (
                            <CheckCircle2 className="h-3 w-3 text-[var(--geist-green)]" />
                          ) : (
                            <Ban className="h-3 w-3 text-[var(--geist-amber)]" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            setPendingDelete([item]);
                          }}
                          className="rounded bg-black/75 p-1 text-white hover:text-[var(--geist-red)] cursor-pointer"
                          title={t("lora.gallery.removeTip")}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="space-y-1 p-1.5">
                    <div
                      title={label}
                      className="truncate text-[10px] font-medium text-[var(--fg-primary)]"
                    >
                      {label}
                    </div>
                    <div className="scroll-x-hidden flex min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap">
                      {maskCount > 0 ? (
                        <Badge variant="red" className="shrink-0">
                          {t("lora.gallery.maskBadge", { count: maskCount })}
                        </Badge>
                      ) : null}
                      {item.watermarkCandidates > 0 ? (
                        <Badge variant="amber" className="shrink-0">{t("lora.mask.candidateBadge", { count: item.watermarkCandidates })}</Badge>
                      ) : null}
                      {item.captionOverride !== undefined ? (
                        <Badge variant="blue" className="shrink-0">
                          {t("lora.gallery.manualBadge")}
                        </Badge>
                      ) : null}
                      <span className="ml-auto shrink-0 tabular-mono text-[10px] text-[var(--fg-muted)]">
                        {t("lora.gallery.wordsCount", { count: tagCount })}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      <ConfirmDialog
        open={pendingDelete !== null && pendingDelete.length > 0}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null);
          }
        }}
        title={t("lora.gallery.deleteTitle")}
        description={(() => {
          const single = pendingDelete?.length === 1 ? pendingDelete[0] : undefined;
          if (single) {
            return t("lora.gallery.deleteSingleDesc", { name: loraItemLabel(single) });
          }
          const preview = pendingDelete?.slice(0, 3).map((i) => loraItemLabel(i)).join(", ") ?? "";
          return t("lora.gallery.deleteBatchDesc", { count: pendingDelete?.length ?? 0, preview });
        })()}
        confirmLabel={t("lora.gallery.confirmRemove")}
        busy={busy}
        onConfirm={() => {
          if (pendingDelete && pendingDelete.length > 0) {
            const batch = pendingDelete;
            setPendingDelete(null);
            void onDeleteItems(batch);
          }
        }}
      />
    </Card>
  );
}
