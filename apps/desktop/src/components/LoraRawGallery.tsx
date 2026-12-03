import { useEffect, useMemo, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  CheckSquare,
  FolderInput,
  ImageOff,
  ImagePlus,
  Square,
  Trash2,
} from "lucide-react";
import { resolveBackendUrl } from "@/api/client";
import type { LoraItem } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export type GalleryFilter = "all" | "auto" | "masked" | "excluded";

interface LoraRawGalleryProps {
  items: LoraItem[];
  filter: GalleryFilter;
  importGroup: string;
  busy: boolean;
  onFilterChange: (next: GalleryFilter) => void;
  onChangeImportGroup: (group: string) => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onToggleExclude: (relPath: string, excluded: boolean) => void;
  onDeleteItems: (items: LoraItem[]) => Promise<void>;
  onSelectItem: (item: LoraItem, visibleItems: LoraItem[]) => void;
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
  onSelectItem,
}: LoraRawGalleryProps) {
  const [selectMode, setSelectMode] = useState(false);
  const [selectedShas, setSelectedShas] = useState<string[]>([]);
  const [pendingDelete, setPendingDelete] = useState<LoraItem[] | null>(null);
  const [failedShas, setFailedShas] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setFailedShas(new Set());
    const valid = new Set(items.map((item) => item.sha256));
    setSelectedShas((prev) => prev.filter((sha) => valid.has(sha)));
  }, [items]);

  const counts = useMemo(
    () => ({
      all: items.length,
      auto: items.filter((i) => !i.excluded && i.captionOverride === null).length,
      masked: items.filter((i) => (i.maskRects?.length ?? 0) > 0).length,
      excluded: items.filter((i) => i.excluded).length,
    }),
    [items],
  );

  const visibleItems = useMemo(() => {
    if (filter === "auto") {
      return items.filter((i) => !i.excluded && i.captionOverride === null);
    }
    if (filter === "masked") {
      return items.filter((i) => (i.maskRects?.length ?? 0) > 0);
    }
    if (filter === "excluded") {
      return items.filter((i) => i.excluded);
    }
    return items;
  }, [items, filter]);

  const selectedSet = useMemo(() => new Set(selectedShas), [selectedShas]);
  const selectedItems = useMemo(() => items.filter((item) => selectedSet.has(item.sha256)), [items, selectedSet]);

  const toggleSelect = (sha: string) => {
    setSelectedShas((prev) => (prev.includes(sha) ? prev.filter((s) => s !== sha) : [...prev, sha]));
  };

  const filterOptions: Array<{ id: GalleryFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: counts.all },
    { id: "auto", label: "待核对", count: counts.auto },
    { id: "masked", label: "已遮罩", count: counts.masked },
    { id: "excluded", label: "已排除", count: counts.excluded },
  ];

  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>原始样本库</CardTitle>
          <Badge variant="outline">{items.length} 张</Badge>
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
                全选当前
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || selectedShas.length === 0}
                onClick={() => setSelectedShas([])}
              >
                取消选择
              </Button>
              <Button
                size="sm"
                variant="destructive"
                disabled={busy || selectedItems.length === 0}
                onClick={() => setPendingDelete(selectedItems)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                移除所选 ({selectedItems.length})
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
                完成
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
                批量管理
              </Button>
              <Input
                value={importGroup}
                onChange={(e) => onChangeImportGroup(e.target.value)}
                placeholder="默认分组"
                className="h-7 w-28 text-[11px]"
              />
              <Button size="sm" variant="secondary" disabled={busy} onClick={onPickFiles}>
                <ImagePlus className="h-3.5 w-3.5" />
                导入图片
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={onPickFolder}>
                <FolderInput className="h-3.5 w-3.5" />
                导入文件夹
              </Button>
            </>
          )}
        </div>
      </CardHeader>

      <CardContent className="pt-3">
        {visibleItems.length === 0 ? (
          <div className="py-8 text-center text-xs text-[var(--fg-muted)]">
            {items.length === 0
              ? "01_raw 目录为空，可点击右上角批量导入图片或直接放入磁盘文件夹后点击「扫描磁盘」"
              : "当前筛选条件下没有匹配样本"}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 max-h-[380px] overflow-y-auto pr-1">
            {visibleItems.map((item) => {
              const selected = selectedSet.has(item.sha256);
              const imgFailed = failedShas.has(item.sha256);
              const maskCount = item.maskRects?.length ?? 0;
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
                    "group overflow-hidden rounded-md border bg-[var(--bg-app)] transition-colors cursor-pointer",
                    selected
                      ? "border-[var(--geist-blue)] ring-1 ring-[var(--geist-blue)]"
                      : item.excluded
                        ? "border-[var(--geist-amber)]/45 opacity-60"
                        : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
                  )}
                >
                  <div className="relative h-28 w-full bg-[var(--bg-surface)]">
                    {imgFailed ? (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-[10px] text-[var(--fg-muted)]">
                        <ImageOff className="h-5 w-5" />
                        <span>图像缺失</span>
                      </div>
                    ) : (
                      <img
                        src={resolveBackendUrl(item.imageUrl)}
                        alt={item.relPath}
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
                        {item.relPath ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleExclude(item.relPath, !item.excluded);
                            }}
                            className="rounded bg-black/75 p-1 text-white cursor-pointer"
                            title={item.excluded ? "恢复使用" : "排除此图"}
                          >
                            {item.excluded ? (
                              <CheckCircle2 className="h-3 w-3 text-[var(--geist-green)]" />
                            ) : (
                              <Ban className="h-3 w-3 text-[var(--geist-amber)]" />
                            )}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            setPendingDelete([item]);
                          }}
                          className="rounded bg-black/75 p-1 text-white hover:text-[var(--geist-red)] cursor-pointer"
                          title="从项目和磁盘移除"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="space-y-1 p-1.5">
                    <div className="truncate text-[10px] font-medium text-[var(--fg-primary)]">
                      {item.relPath || item.sha256.slice(0, 8)}
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <Badge variant="outline">{item.groupFolder}</Badge>
                      <div className="flex items-center gap-1">
                        {maskCount > 0 ? <Badge variant="red">遮罩 {maskCount}</Badge> : null}
                        {item.captionOverride !== null ? <Badge variant="blue">手动</Badge> : null}
                        <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                          {item.tagCount ?? item.tagsPreview.length} 词
                        </span>
                      </div>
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
        title="确认移除选中样本图片？"
        description={(() => {
          const single = pendingDelete?.length === 1 ? pendingDelete[0] : undefined;
          if (single) {
            return `将从磁盘 01_raw 目录永久删除「${single.relPath || single.sha256.slice(0, 12)}」并同步清理相关排除与水印蒙版记录。`;
          }
          const preview = pendingDelete?.slice(0, 3).map((i) => i.relPath || i.sha256.slice(0, 8)).join("、") ?? "";
          return `将从磁盘 01_raw 目录永久删除选中的 ${pendingDelete?.length ?? 0} 张图片（如 ${preview}），该操作不可撤销。`;
        })()}
        confirmLabel="确认移除"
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
