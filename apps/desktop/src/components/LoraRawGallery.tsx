import { Ban, CheckCircle2, FolderInput, ImagePlus } from "lucide-react";
import { resolveBackendUrl } from "@/api/client";
import type { LoraItem } from "@/api/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

interface LoraRawGalleryProps {
  items: LoraItem[];
  importGroup: string;
  busy: boolean;
  onChangeImportGroup: (group: string) => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onToggleExclude: (relPath: string, excluded: boolean) => void;
  onSelectItem: (item: LoraItem) => void;
}

export function LoraRawGallery({
  items,
  importGroup,
  busy,
  onChangeImportGroup,
  onPickFiles,
  onPickFolder,
  onToggleExclude,
  onSelectItem,
}: LoraRawGalleryProps) {
  return (
    <Card>
      <CardHeader className="py-2.5 border-b border-[var(--border-hairline)] flex-wrap">
        <div className="flex items-center gap-2">
          <CardTitle>原始样本库</CardTitle>
          <Badge variant="outline">{items.length} 张</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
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
        </div>
      </CardHeader>

      <CardContent className="pt-3">
        {items.length === 0 ? (
          <div className="py-8 text-center text-xs text-[var(--fg-muted)]">
            01_raw 目录为空，可点击右上角批量导入图片或直接放入磁盘文件夹后点击“扫描磁盘”
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 max-h-[340px] overflow-y-auto pr-1">
            {items.map((item) => (
              <div
                key={item.sha256}
                role="button"
                tabIndex={0}
                onClick={() => onSelectItem(item)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectItem(item);
                  }
                }}
                className={cn(
                  "group overflow-hidden rounded-md border bg-[var(--bg-app)] transition-colors cursor-pointer",
                  item.excluded
                    ? "border-[var(--geist-amber)]/45 opacity-60"
                    : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
                )}
              >
                <div className="relative h-28 w-full bg-[var(--bg-surface)]">
                  <img
                    src={resolveBackendUrl(item.imageUrl)}
                    alt={item.relPath}
                    className="h-full w-full object-cover"
                  />
                  {item.relPath ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleExclude(item.relPath, !item.excluded);
                      }}
                      className="absolute right-1.5 top-1.5 rounded bg-black/75 p-1 text-white opacity-0 transition-opacity group-hover:opacity-100 cursor-pointer"
                      title={item.excluded ? "恢复使用" : "排除此图"}
                    >
                      {item.excluded ? (
                        <CheckCircle2 className="h-3 w-3 text-[var(--geist-green)]" />
                      ) : (
                        <Ban className="h-3 w-3 text-[var(--geist-amber)]" />
                      )}
                    </button>
                  ) : null}
                </div>
                <div className="space-y-1 p-1.5">
                  <div className="truncate text-[10px] font-medium text-[var(--fg-primary)]">
                    {item.relPath || item.sha256.slice(0, 8)}
                  </div>
                  <div className="flex items-center justify-between gap-1">
                    <Badge variant="outline">{item.groupFolder}</Badge>
                    <div className="flex items-center gap-1">
                      {item.captionOverride !== null ? <Badge variant="blue">手动</Badge> : null}
                      <span className="tabular-mono text-[10px] text-[var(--fg-muted)]">
                        {item.tagCount ?? item.tagsPreview.length} 词
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
