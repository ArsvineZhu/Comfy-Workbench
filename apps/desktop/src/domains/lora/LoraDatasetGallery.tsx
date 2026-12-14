import { useMemo, useState } from "react";
import type {
  LoraBatchTagInput,
  LoraItemSeed,
  LoraProjectItemView,
  QuickTagGroup,
} from "@comfy-workbench/protocol";
import { Ban, CheckCircle2, CheckSquare, FolderInput, ImagePlus, Plus, ScanSearch, Sparkles, Square, Tags, Trash2 } from "lucide-react";
import { mediaUrl } from "../../infra/ipc";
import { useI18n } from "../../infra/i18n";
import { Badge, Button, Card, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Input, SafeImage, SearchInput, SegmentedControl } from "../../ui";
import { DEFAULT_QUICK_TAG_GROUPS, type LoraGalleryFilter, itemDisplayCaption, splitCaptionTags, tx } from "./loraTypes";

interface LoraDatasetGalleryProps {
  readonly projectName: string;
  readonly items: readonly LoraProjectItemView[];
  readonly quickTagGroups: readonly QuickTagGroup[];
  readonly busy: boolean;
  readonly onTriggerFileUpload: () => void;
  readonly onImportPathsToProject: (paths: readonly string[], groupFolder: string) => Promise<void>;
  readonly onBatchUpsertSeeds: (seeds: readonly LoraItemSeed[]) => Promise<void>;
  readonly onAutoTagProject: () => Promise<void>;
  readonly onWatermarkScanProject: () => Promise<void>;
  readonly onBatchTag: (input: Omit<LoraBatchTagInput, "projectName">) => Promise<void>;
  readonly onToggleExclude: (sha256: string, excluded: boolean) => Promise<void>;
  readonly onDeleteItems: (sha256s: readonly string[]) => Promise<void>;
  readonly onSaveQuickGroups: (groups: readonly QuickTagGroup[]) => Promise<void>;
  readonly onOpenItemEditor: (sha256: string, orderedShas: readonly string[]) => void;
}

interface GalleryFilterState {
  readonly filter: LoraGalleryFilter;
  readonly query: string;
  readonly groupFolder: string;
}

interface GallerySelectionState {
  readonly selectMode: boolean;
  readonly selectedShas: readonly string[];
}

interface BatchTagFormState {
  readonly tagsText: string;
  readonly replaceFrom: string;
  readonly replaceTo: string;
}

interface PathImportModalState {
  readonly open: boolean;
  readonly pathsRaw: string;
  readonly seedShasRaw: string;
}

interface QuickGroupDraftState {
  readonly name: string;
  readonly tags: string;
}

export function LoraDatasetGallery({
  projectName,
  items,
  quickTagGroups,
  busy,
  onTriggerFileUpload,
  onImportPathsToProject,
  onBatchUpsertSeeds,
  onAutoTagProject,
  onWatermarkScanProject,
  onBatchTag,
  onToggleExclude,
  onDeleteItems,
  onSaveQuickGroups,
  onOpenItemEditor,
}: LoraDatasetGalleryProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const [viewFilter, setViewFilter] = useState<GalleryFilterState>({
    filter: "all",
    query: "",
    groupFolder: "default",
  });
  const [selection, setSelection] = useState<GallerySelectionState>({
    selectMode: false,
    selectedShas: [],
  });
  const [batchForm, setBatchForm] = useState<BatchTagFormState>({
    tagsText: "",
    replaceFrom: "",
    replaceTo: "",
  });
  const [importModal, setImportModal] = useState<PathImportModalState>({
    open: false,
    pathsRaw: "",
    seedShasRaw: "",
  });
  const [quickGroupForm, setQuickGroupForm] = useState<QuickGroupDraftState>({
    name: "",
    tags: "",
  });
  const [confirmDeleteShas, setConfirmDeleteShas] = useState<readonly string[] | null>(null);

  const { filter, query, groupFolder } = viewFilter;
  const { selectMode, selectedShas } = selection;

  const effectiveGroups =
    quickTagGroups.length > 0 ? quickTagGroups : DEFAULT_QUICK_TAG_GROUPS;

  const filteredItems = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === "active" && item.excluded) return false;
      if (filter === "excluded" && !item.excluded) return false;
      if (filter === "masked" && !(item.maskRects && item.maskRects.length > 0)) return false;
      if (filter === "untagged" && itemDisplayCaption(item).length > 0) return false;
      if (needle) {
        const caption = itemDisplayCaption(item).toLowerCase();
        const shaHit = item.sha256.toLowerCase().includes(needle);
        const folderHit = item.groupFolder.toLowerCase().includes(needle);
        if (!caption.includes(needle) && !shaHit && !folderHit) return false;
      }
      return true;
    });
  }, [filter, items, query]);

  const validSelected = selectedShas.filter((sha) => items.some((i) => i.sha256 === sha));
  const targetShas = selectMode && validSelected.length > 0 ? validSelected : undefined;

  const toggleSelect = (sha256: string) => {
    setSelection((prev) => ({
      ...prev,
      selectedShas: prev.selectedShas.includes(sha256)
        ? prev.selectedShas.filter((item) => item !== sha256)
        : [...prev.selectedShas, sha256],
    }));
  };

  const filterOptions: readonly { value: LoraGalleryFilter; label: string }[] = [
    { value: "all", label: `${tx(locale, "全部", "All")} (${items.length})` },
    { value: "active", label: tx(locale, "启用", "Active") },
    { value: "masked", label: tx(locale, "含遮罩", "Masked") },
    { value: "untagged", label: tx(locale, "未打标", "Untagged") },
    { value: "excluded", label: tx(locale, "已排除", "Excluded") },
  ];

  const handleAddQuickGroup = async () => {
    const parsedTags = splitCaptionTags(quickGroupForm.tags);
    if (!quickGroupForm.name.trim() || parsedTags.length === 0) return;
    const next = [
      ...effectiveGroups.filter((g) => g.name !== quickGroupForm.name.trim()),
      { name: quickGroupForm.name.trim(), tags: parsedTags },
    ];
    await onSaveQuickGroups(next);
    setQuickGroupForm({ name: "", tags: "" });
  };

  return (
    <div className="space-y-4">
      <Card className="p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="primary" disabled={busy} onClick={onTriggerFileUpload}>
              <ImagePlus className="h-3.5 w-3.5" />
              <span>{tx(locale, "上传样本图像", "Upload Samples")}</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => setImportModal((prev) => ({ ...prev, open: true }))}
            >
              <FolderInput className="h-3.5 w-3.5" />
              <span>{tx(locale, "本地路径 / 素材 SHA 导入", "Import Paths / SHAs")}</span>
            </Button>
            <Input
              value={groupFolder}
              onChange={(e) => setViewFilter((prev) => ({ ...prev, groupFolder: e.currentTarget.value }))}
              placeholder="groupFolder"
              aria-label="Import group folder"
              className="w-32 font-mono text-xs"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || items.length === 0}
              onClick={() => void onAutoTagProject()}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{t("lora.samples.tagIncremental")}</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || items.length === 0}
              onClick={() => void onWatermarkScanProject()}
            >
              <ScanSearch className="h-3.5 w-3.5" />
              <span>{t("lora.mask.scanProject")}</span>
            </Button>
            <Button
              size="sm"
              variant={selectMode ? "secondary" : "outline"}
              onClick={() =>
                setSelection((prev) => ({
                  selectMode: !prev.selectMode,
                  selectedShas: [],
                }))
              }
            >
              {selectMode ? <CheckSquare className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
              <span>{tx(locale, "批量选择", "Batch Select")}</span>
            </Button>
          </div>
        </div>
        <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">
              {tx(locale, "快捷标签栏 (Quick-Tag Bar)", "Quick-Tag Bar")}
              {targetShas ? ` · ${targetShas.length} selected` : ` · ${projectName}`}
            </span>
            <div className="flex items-center gap-1.5">
              <Input
                value={quickGroupForm.name}
                onChange={(e) => setQuickGroupForm((prev) => ({ ...prev, name: e.currentTarget.value }))}
                placeholder={tx(locale, "新分组名", "Group name")}
                aria-label="Quick tag group name"
                className="w-28"
              />
              <Input
                value={quickGroupForm.tags}
                onChange={(e) => setQuickGroupForm((prev) => ({ ...prev, tags: e.currentTarget.value }))}
                placeholder="tag1, tag2"
                aria-label="Quick tag group tags"
                className="w-40"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !quickGroupForm.name.trim() || !quickGroupForm.tags.trim()}
                onClick={() => void handleAddQuickGroup()}
              >
                <Plus className="h-3 w-3" />
                <span>{t("common.add")}</span>
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {effectiveGroups.map((grp) => (
              <div
                key={grp.name}
                className="flex flex-wrap items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] px-2 py-1"
              >
                <span className="font-semibold text-[var(--fg-secondary)]">{grp.name}:</span>
                {grp.tags.map((tag) => (
                  <button
                    key={`${grp.name}-${tag}`}
                    type="button"
                    disabled={busy || items.length === 0}
                    onClick={() =>
                      void onBatchTag({
                        ...(targetShas ? { sha256s: targetShas } : {}),
                        addTags: [tag],
                      })
                    }
                    className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] hover:border-[var(--geist-blue)] cursor-pointer"
                  >
                    +{tag}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="grid gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-xs lg:grid-cols-2">
          <div className="flex items-center gap-1.5">
            <Input
              value={batchForm.tagsText}
              onChange={(e) => setBatchForm((prev) => ({ ...prev, tagsText: e.currentTarget.value }))}
              placeholder={tx(locale, "批量增删标签 (逗号分隔)…", "Batch add/remove tags…")}
              aria-label="Batch tags input"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !batchForm.tagsText.trim()}
              onClick={() => {
                const parsed = splitCaptionTags(batchForm.tagsText);
                if (parsed.length > 0) {
                  void onBatchTag({ ...(targetShas ? { sha256s: targetShas } : {}), addTags: parsed });
                  setBatchForm((prev) => ({ ...prev, tagsText: "" }));
                }
              }}
            >
              <Tags className="h-3 w-3" />
              <span>+Tag</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !batchForm.tagsText.trim()}
              onClick={() => {
                const parsed = splitCaptionTags(batchForm.tagsText);
                if (parsed.length > 0) {
                  void onBatchTag({
                    ...(targetShas ? { sha256s: targetShas } : {}),
                    removeTags: parsed,
                  });
                  setBatchForm((prev) => ({ ...prev, tagsText: "" }));
                }
              }}
            >
              <span>-Tag</span>
            </Button>
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              value={batchForm.replaceFrom}
              onChange={(e) => setBatchForm((prev) => ({ ...prev, replaceFrom: e.currentTarget.value }))}
              placeholder={tx(locale, "替换原词…", "Replace tag…")}
              aria-label="Replace tag from"
            />
            <span>→</span>
            <Input
              value={batchForm.replaceTo}
              onChange={(e) => setBatchForm((prev) => ({ ...prev, replaceTo: e.currentTarget.value }))}
              placeholder={tx(locale, "替换为…", "With tag…")}
              aria-label="Replace tag to"
            />
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !batchForm.replaceFrom.trim() || !batchForm.replaceTo.trim()}
              onClick={() => {
                void onBatchTag({
                  ...(targetShas ? { sha256s: targetShas } : {}),
                  replaceFrom: batchForm.replaceFrom.trim(),
                  replaceTo: batchForm.replaceTo.trim(),
                });
                setBatchForm((prev) => ({ ...prev, replaceFrom: "", replaceTo: "" }));
              }}
            >
              <span>{tx(locale, "批量替换", "Replace")}</span>
            </Button>
            {selectMode && validSelected.length > 0 ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => setConfirmDeleteShas(validSelected)}
              >
                <Trash2 className="h-3 w-3" />
                <span>({validSelected.length})</span>
              </Button>
            ) : null}
          </div>
        </div>
      </Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl
          size="sm"
          value={filter}
          onValueChange={(next) => setViewFilter((prev) => ({ ...prev, filter: next }))}
          options={filterOptions}
          aria-label="Filter dataset items"
        />
        <div className="w-64">
          <SearchInput
            value={query}
            onValueChange={(next) => setViewFilter((prev) => ({ ...prev, query: next }))}
            placeholder={tx(locale, "搜索标注词、目录或 SHA…", "Search captions, folders, or SHA…")}
            aria-label="Search dataset items"
          />
        </div>
      </div>
      {filteredItems.length === 0 ? (
        <Card className="border-dashed p-10 text-center text-xs text-[var(--fg-muted)]">
          {tx(locale, "当前筛选条件下暂无训练样本", "No dataset samples match the active filter.")}
        </Card>
      ) : (
        <div className="lora-gallery-grid">
          {filteredItems.map((item) => {
            const checked = validSelected.includes(item.sha256);
            const caption = itemDisplayCaption(item);
            const maskCount = item.maskRects?.length ?? 0;
            const blurred = item.safety.blurred || item.safety.level === "unknown" || item.safety.level === "explicit";
            return (
              <article
                key={item.sha256}
                className="lora-sample-card"
                data-excluded={item.excluded}
                data-selected={checked}
              >
                <div
                  role="button"
                  tabIndex={0}
                  className="lora-sample-card__media"
                  onClick={() =>
                    selectMode
                      ? toggleSelect(item.sha256)
                      : onOpenItemEditor(
                          item.sha256,
                          filteredItems.map((i) => i.sha256),
                        )
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (selectMode) {
                        toggleSelect(item.sha256);
                      } else {
                        onOpenItemEditor(
                          item.sha256,
                          filteredItems.map((i) => i.sha256),
                        );
                      }
                    }
                  }}
                >
                  <SafeImage
                    src={mediaUrl("thumb", item.sha256)}
                    alt={item.sha256.slice(0, 10)}
                    loading="lazy"
                    data-blurred={blurred}
                    className="lora-sample-card__img"
                  />
                  <div className="absolute left-1.5 top-1.5 flex flex-wrap gap-1">
                    <Badge variant="outline">{item.groupFolder}</Badge>
                    {maskCount > 0 ? <Badge variant="red">mask {maskCount}</Badge> : null}
                    {item.excluded ? <Badge variant="amber">excluded</Badge> : null}
                  </div>
                </div>
                <div className="lora-sample-card__body">
                  <div className="flex items-center justify-between font-mono text-[10px] text-[var(--fg-muted)]">
                    <span>{item.sha256.slice(0, 8)}</span>
                    <span>
                      {item.width}×{item.height}
                    </span>
                  </div>
                  <p className="line-clamp-2 min-h-[2.1em] text-[var(--fg-secondary)]">
                    {caption || tx(locale, "(未标注)", "(untagged)")}
                  </p>
                  <div className="flex items-center justify-between pt-0.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onToggleExclude(item.sha256, !item.excluded)}
                      className="inline-flex items-center gap-1 text-[11px] text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] cursor-pointer"
                    >
                      {item.excluded ? (
                        <>
                          <CheckCircle2 className="h-3 w-3 text-[var(--geist-green)]" />
                          <span>{tx(locale, "恢复", "Include")}</span>
                        </>
                      ) : (
                        <>
                          <Ban className="h-3 w-3 text-[var(--geist-amber)]" />
                          <span>{tx(locale, "排除", "Exclude")}</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Remove sample ${item.sha256.slice(0, 8)}`}
                      onClick={() => setConfirmDeleteShas([item.sha256])}
                      className="text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
      <Dialog
        open={importModal.open}
        onOpenChange={(open) => setImportModal((prev) => ({ ...prev, open }))}
      >
        <DialogContent className="max-w-md space-y-3">
          <DialogHeader>
            <DialogTitle>{tx(locale, "导入本地目录路径或关联既有素材 SHA-256", "Import Local Paths or Vault SHAs")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2.5 text-xs">
            <label className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">
                {tx(locale, "本地图像文件或文件夹路径 (每行一个)", "Local file or folder paths (one per line)")}
              </span>
              <textarea
                rows={3}
                value={importModal.pathsRaw}
                onChange={(e) => setImportModal((prev) => ({ ...prev, pathsRaw: e.currentTarget.value }))}
                placeholder="D:\Datasets\character_raw"
                aria-label="Dataset local import paths"
                className="ui-input w-full p-2 font-mono text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[var(--fg-secondary)]">
                {tx(locale, "或直接填入已有素材库 SHA-256 (逗号/换行分隔)", "Or existing Asset Vault SHA-256 IDs")}
              </span>
              <textarea
                rows={2}
                value={importModal.seedShasRaw}
                onChange={(e) => setImportModal((prev) => ({ ...prev, seedShasRaw: e.currentTarget.value }))}
                placeholder="a1b2c3d4..."
                aria-label="Existing asset SHA-256 list"
                className="ui-input w-full p-2 font-mono text-xs"
              />
            </label>
          </div>
          <DialogFooter className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setImportModal((prev) => ({ ...prev, open: false }))}
            >
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy || (!importModal.pathsRaw.trim() && !importModal.seedShasRaw.trim())}
              onClick={() => {
                void (async () => {
                  const paths = importModal.pathsRaw
                    .split(/[\r\n]+/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (paths.length > 0) {
                    await onImportPathsToProject(paths, groupFolder.trim() || "default");
                  }
                  const shas = splitCaptionTags(importModal.seedShasRaw);
                  if (shas.length > 0) {
                    await onBatchUpsertSeeds(
                      shas.map((sha256) => ({
                        sha256,
                        groupFolder: groupFolder.trim() || "default",
                        excluded: false,
                      })),
                    );
                  }
                  setImportModal({ open: false, pathsRaw: "", seedShasRaw: "" });
                })();
              }}
            >
              {tx(locale, "加入训练集", "Add to Project")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmDeleteShas !== null}
        onOpenChange={(open) => !open && setConfirmDeleteShas(null)}
        title={tx(locale, "从训练集中移除样本", "Remove Samples from Dataset")}
        description={tx(
          locale,
          `确认从当前 LoRA 工程移除 ${confirmDeleteShas?.length ?? 0} 张样本？`,
          `Remove ${confirmDeleteShas?.length ?? 0} sample(s) from this LoRA dataset?`,
        )}
        confirmLabel={t("common.delete")}
        busy={busy}
        onConfirm={() => {
          const targets = confirmDeleteShas;
          setConfirmDeleteShas(null);
          if (targets && targets.length > 0) {
            void onDeleteItems(targets);
          }
        }}
      />
    </div>
  );
}
