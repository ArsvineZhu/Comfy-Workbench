import { useState } from "react";
import type { AssetSummary, MediaPolicyMode } from "@comfy-workbench/protocol";
import { Check, CheckSquare, FolderInput, ImagePlus, ShieldAlert, Square, Tags, Trash2 } from "lucide-react";
import { mediaUrl } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, SafeImage, SearchInput, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui";
import { ORIGIN_FILTERS, formatByteSize, safetyBadgeVariant, shortSha, shouldOccludeAsset, splitTagList, tx } from "./visionTypes";

interface VisionGalleryRailProps {
  readonly assets: readonly AssetSummary[];
  readonly selectedSha: string | null;
  readonly originFilter: string;
  readonly tagFilter: string;
  readonly policyMode: MediaPolicyMode;
  readonly revealedShas: ReadonlySet<string>;
  readonly busy: boolean;
  readonly onSelectSha: (sha256: string) => void;
  readonly onOriginFilterChange: (origin: string) => void;
  readonly onTagFilterChange: (tag: string) => void;
  readonly onTriggerFilePicker: () => void;
  readonly onImportPaths: (paths: readonly string[], originKind: string) => Promise<void>;
  readonly onBatchNsfwScan: (sha256s: readonly string[], preferGpu: boolean, usePixai: boolean) => Promise<void>;
  readonly onBatchTagsUpdate: (
    sha256s: readonly string[],
    mode: "add" | "remove" | "clear",
    tags: readonly string[],
  ) => Promise<void>;
  readonly onPurgeOrphans: () => Promise<void>;
  readonly onDeleteAsset: (sha256: string, deleteBlob: boolean) => Promise<void>;
}

export function VisionGalleryRail({
  assets,
  selectedSha,
  originFilter,
  tagFilter,
  policyMode,
  revealedShas,
  busy,
  onSelectSha,
  onOriginFilterChange,
  onTagFilterChange,
  onTriggerFilePicker,
  onImportPaths,
  onBatchNsfwScan,
  onBatchTagsUpdate,
  onPurgeOrphans,
  onDeleteAsset,
}: VisionGalleryRailProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [multiMode, setMultiMode] = useState(false);
  const [checkedShas, setCheckedShas] = useState<string[]>([]);
  const [batchTagInput, setBatchTagInput] = useState("");
  const [batchUsePixai, setBatchUsePixai] = useState(true);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [rawPathsText, setRawPathsText] = useState("");
  const [importOrigin, setImportOrigin] = useState("imported");
  const [deleteTargetSha, setDeleteTargetSha] = useState<string | null>(null);
  const [deletePhysicalBlob, setDeletePhysicalBlob] = useState(false);
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);

  const validChecked = checkedShas.filter((sha) => assets.some((a) => a.sha256 === sha));

  const toggleChecked = (sha256: string) => {
    setCheckedShas((prev) =>
      prev.includes(sha256) ? prev.filter((item) => item !== sha256) : [...prev, sha256],
    );
  };

  const selectAllVisible = () => {
    if (validChecked.length === assets.length) {
      setCheckedShas([]);
    } else {
      setCheckedShas(assets.map((item) => item.sha256));
    }
  };

  const handleConfirmImportPaths = async () => {
    const paths = rawPathsText
      .split(/[\r\n]+/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (paths.length === 0) {
      return;
    }
    await onImportPaths(paths, importOrigin);
    setRawPathsText("");
    setImportDialogOpen(false);
  };

  const handleRunBatchTag = async (mode: "add" | "remove" | "clear") => {
    if (validChecked.length === 0) {
      return;
    }
    const parsed = splitTagList(batchTagInput);
    if (parsed.length === 0) {
      return;
    }
    await onBatchTagsUpdate(validChecked, mode, parsed);
    setBatchTagInput("");
  };

  return (
    <aside className="vision-rail" aria-label={t("vision.savedAssets")}>
      <div className="vision-rail__controls">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="primary" disabled={busy} onClick={onTriggerFilePicker}>
            <ImagePlus className="h-3.5 w-3.5" />
            <span>{t("vision.pickImages")}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => setImportDialogOpen(true)}
          >
            <FolderInput className="h-3.5 w-3.5" />
            <span>{tx(locale, "路径导入", "Import Path")}</span>
          </Button>
          <Button
            size="sm"
            variant={multiMode ? "secondary" : "outline"}
            onClick={() => {
              setMultiMode((v) => !v);
              setCheckedShas([]);
            }}
          >
            {multiMode ? <CheckSquare className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
            <span>{tx(locale, "多选", "Select")}</span>
          </Button>
        </div>
        <SearchInput
          value={tagFilter}
          onValueChange={onTagFilterChange}
          placeholder={tx(locale, "按标签筛选素材…", "Filter assets by tag…")}
          aria-label={tx(locale, "按标签筛选素材", "Filter assets by tag")}
        />
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <Select value={originFilter} onValueChange={onOriginFilterChange}>
              <SelectTrigger aria-label={tx(locale, "来源筛选", "Origin filter")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ORIGIN_FILTERS.map((origin) => (
                  <SelectItem key={origin} value={origin}>
                    {origin === "all" ? tx(locale, "全部来源", "All Origins") : origin}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setConfirmPurgeOpen(true)}
            title={tx(locale, "清理无引用的孤儿图像与缩略图缓存", "Purge orphaned blobs and thumbnails")}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{tx(locale, "清理孤儿", "GC")}</span>
          </Button>
        </div>
      </div>
      {multiMode ? (
        <div className="vision-rail__batch-box">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">
              {tx(locale, `已选 ${validChecked.length} / ${assets.length}`, `${validChecked.length} / ${assets.length} selected`)}
            </span>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" onClick={selectAllVisible}>
                {validChecked.length === assets.length
                  ? tx(locale, "取消全选", "None")
                  : tx(locale, "全选", "All")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || validChecked.length === 0}
                onClick={() => void onBatchNsfwScan(validChecked, true, batchUsePixai)}
              >
                <ShieldAlert className="h-3 w-3" />
                <span>{tx(locale, "批量扫描 NSFW", "Scan NSFW")}</span>
              </Button>
            </div>
          </div>
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
            <input
              type="checkbox"
              checked={batchUsePixai}
              onChange={(e) => setBatchUsePixai(e.currentTarget.checked)}
            />
            <span>{tx(locale, "启用 PixAI ONNX 标签精扫", "Use PixAI ONNX deep scan")}</span>
          </label>
          <div className="flex items-center gap-1">
            <Input
              value={batchTagInput}
              onChange={(e) => setBatchTagInput(e.currentTarget.value)}
              placeholder={tx(locale, "批量标签 (逗号分隔)…", "Batch tags (comma-separated)…")}
              aria-label={tx(locale, "批量标签输入", "Batch tags input")}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || validChecked.length === 0 || !batchTagInput.trim()}
              onClick={() => void handleRunBatchTag("add")}
            >
              <Tags className="h-3 w-3" />
              <span>{tx(locale, "批量添加", "+Tag")}</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || validChecked.length === 0 || !batchTagInput.trim()}
              onClick={() => void handleRunBatchTag("remove")}
            >
              <span>{tx(locale, "批量屏蔽", "-Tag")}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || validChecked.length === 0 || !batchTagInput.trim()}
              onClick={() => void handleRunBatchTag("clear")}
            >
              <span>{tx(locale, "清除覆盖", "Reset")}</span>
            </Button>
          </div>
        </div>
      ) : null}
      {assets.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--fg-muted)]">
          <p>{t("vision.emptyTitle")}</p>
          <Button size="sm" variant="primary" disabled={busy} onClick={onTriggerFilePicker}>
            {t("vision.emptyImport")}
          </Button>
        </div>
      ) : (
        <div className="vision-rail__grid">
          {assets.map((asset) => {
            const isSelected = asset.sha256 === selectedSha;
            const isChecked = validChecked.includes(asset.sha256);
            const occluded = shouldOccludeAsset(
              asset.safety,
              policyMode,
              revealedShas.has(asset.sha256),
            );
            const hiddenByPolicy = occluded && policyMode === "hide";
            return (
              <div
                key={asset.sha256}
                className="vision-thumb-card"
                data-selected={isSelected}
              >
                {multiMode ? (
                  <button
                    type="button"
                    className="vision-thumb-card__check"
                    data-checked={isChecked}
                    aria-label={tx(locale, `勾选 ${shortSha(asset.sha256)}`, `Select ${shortSha(asset.sha256)}`)}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleChecked(asset.sha256);
                    }}
                  >
                    {isChecked ? <Check className="h-3 w-3" /> : null}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="w-full text-left"
                  onClick={() => (multiMode ? toggleChecked(asset.sha256) : onSelectSha(asset.sha256))}
                  aria-label={`Asset ${shortSha(asset.sha256, 12)}`}
                >
                  <div className="vision-thumb-card__media">
                    <SafeImage
                      allowReveal={false}
                      src={mediaUrl("thumb", asset.sha256)}
                      alt={shortSha(asset.sha256, 12)}
                      loading="lazy"
                      data-occluded={occluded}
                      data-hidden-policy={hiddenByPolicy}
                      className="vision-thumb-card__img"
                    />
                    {asset.blobMissing ? (
                      <Badge variant="red" className="absolute bottom-1 left-1 text-[10px]">
                        {tx(locale, "缺失文件", "Blob Missing")}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="vision-thumb-card__meta">
                    <span>{shortSha(asset.sha256, 8)}</span>
                    <Badge variant={safetyBadgeVariant(asset.safety.level)} className="text-[10px]">
                      {asset.safety.level}
                    </Badge>
                  </div>
                </button>
                {isSelected && !multiMode ? (
                  <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-1.5 py-1 text-[10px] text-[var(--fg-muted)]">
                    <span>{formatByteSize(asset.sizeBytes)}</span>
                    <button
                      type="button"
                      className="text-[var(--geist-red)] hover:underline"
                      aria-label={tx(locale, "删除当前素材", "Delete selected asset")}
                      onClick={() => {
                        setDeletePhysicalBlob(false);
                        setDeleteTargetSha(asset.sha256);
                      }}
                    >
                      {t("common.delete")}
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      <Dialog open={importDialogOpen} onOpenChange={setImportDialogOpen}>
        <DialogContent className="max-w-md space-y-3">
          <DialogHeader>
            <DialogTitle>{tx(locale, "从本地路径流式导入素材", "Stream-Import Local Paths")}</DialogTitle>
            <DialogDescription>
              {tx(
                locale,
                "输入一个或多个本地图像文件或文件夹绝对路径（每行一个），由宿主直接计算 SHA-256 归档，零浏览器内存拷贝。",
                "Enter one or more local image file or folder paths (one per line) for zero-copy SHA-256 archival.",
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-xs">
            <textarea
              rows={4}
              value={rawPathsText}
              onChange={(e) => setRawPathsText(e.currentTarget.value)}
              placeholder={tx(locale, "D:\\Datasets\\illust_01.png\nD:\\Datasets\\raw_folder", "/path/to/image.png\n/path/to/folder")}
              aria-label={tx(locale, "本地路径列表", "Local file or directory paths")}
              className="ui-input w-full p-2 font-mono text-xs"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--fg-secondary)]">{tx(locale, "来源标记", "Origin Kind")}</span>
              <Input
                value={importOrigin}
                onChange={(e) => setImportOrigin(e.currentTarget.value)}
                className="w-44"
                aria-label="Origin kind"
              />
            </div>
          </div>
          <DialogFooter className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setImportDialogOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !rawPathsText.trim()}
              onClick={() => void handleConfirmImportPaths()}
            >
              {tx(locale, "执行导入", "Import Paths")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={deleteTargetSha !== null} onOpenChange={(open) => !open && setDeleteTargetSha(null)}>
        <DialogContent className="max-w-sm space-y-3">
          <DialogHeader>
            <DialogTitle>{tx(locale, "删除素材记录", "Delete Asset")}</DialogTitle>
            <DialogDescription>
              {tx(
                locale,
                `确认移除素材 ${deleteTargetSha ? shortSha(deleteTargetSha, 12) : ""}？`,
                `Remove asset ${deleteTargetSha ? shortSha(deleteTargetSha, 12) : ""}?`,
              )}
            </DialogDescription>
          </DialogHeader>
          <label className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <input
              type="checkbox"
              checked={deletePhysicalBlob}
              onChange={(e) => setDeletePhysicalBlob(e.currentTarget.checked)}
            />
            <span>{tx(locale, "同时物理删除底层内容寻址 Blob 文件", "Also delete physical CAS blob file")}</span>
          </label>
          <DialogFooter className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setDeleteTargetSha(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => {
                const target = deleteTargetSha;
                setDeleteTargetSha(null);
                if (target) {
                  void onDeleteAsset(target, deletePhysicalBlob);
                }
              }}
            >
              {t("common.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmPurgeOpen}
        onOpenChange={setConfirmPurgeOpen}
        title={tx(locale, "清理孤儿 Blob 与缩略图", "Purge Orphaned Blobs & Thumbnails")}
        description={tx(
          locale,
          "扫描内容寻址存储目录并移除未被任何素材、运行记录或训练集引用的孤儿文件。",
          "Scan CAS storage and reclaim blobs and thumbnails unreferenced by any asset, run, or dataset.",
        )}
        confirmLabel={tx(locale, "立即清理", "Purge Orphans")}
        variant="primary"
        busy={busy}
        onConfirm={() => void onPurgeOrphans()}
      />
    </aside>
  );
}
