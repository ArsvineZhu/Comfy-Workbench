import { useMemo, useRef, useState } from "react";
import {
  CheckSquare,
  Edit3,
  EyeOff,
  FolderInput,
  ImagePlus,
  Plus,
  ScanSearch,
  Sparkles,
  Tag,
  Trash2,
} from "lucide-react";
import type {
  LoraProjectDetail,
  LoraProjectItemView,
  QuickTagGroup,
} from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  SafeImage,
  SearchInput,
  SegmentedControl,
} from "../../ui";
import {
  DEFAULT_QUICK_TAG_GROUPS,
  itemDisplayCaption,
  splitCaptionTags,
  type LoraGalleryFilter,
} from "./loraTypes";

export interface LoraDatasetGalleryProps {
  readonly detail: LoraProjectDetail;
  readonly busy: boolean;
  readonly onOpenItemModal: (sha256: string) => void;
  readonly onUploadSampleFiles: (
    files: FileList | readonly File[],
    groupFolder: string,
  ) => Promise<void>;
  readonly onImportPathsAndShas: (
    paths: string[],
    shas: string[],
    groupFolder: string,
  ) => Promise<void>;
  readonly onAutoTag: () => Promise<void>;
  readonly onWatermarkScan: () => Promise<void>;
  readonly onBatchTag: (
    sha256s: string[],
    addTags: string[],
    removeTags: string[],
    replaceFrom?: string,
    replaceTo?: string,
  ) => Promise<void>;
  readonly onToggleExclude: (item: LoraProjectItemView) => Promise<void>;
  readonly onDeleteItems: (sha256s: string[]) => Promise<void>;
  readonly onUpdateQuickGroups: (groups: QuickTagGroup[]) => Promise<void>;
}

export function LoraDatasetGallery({
  detail,
  busy,
  onOpenItemModal,
  onUploadSampleFiles,
  onImportPathsAndShas,
  onAutoTag,
  onWatermarkScan,
  onBatchTag,
  onToggleExclude,
  onDeleteItems,
  onUpdateQuickGroups,
}: LoraDatasetGalleryProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [filter, setFilter] = useState<LoraGalleryFilter>("all");
  const [searchText, setSearchText] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selectedShas, setSelectedShas] = useState<string[]>([]);
  const [batchForm, setBatchForm] = useState({ tags: "", from: "", to: "" });
  const [importForm, setImportForm] = useState({
    open: false,
    groupFolder: "default",
    rawPaths: "",
    rawShas: "",
  });
  const [quickForm, setQuickForm] = useState({ open: false, name: "", tags: "" });
  const [confirmDeleteShas, setConfirmDeleteShas] = useState<string[] | null>(null);

  const quickGroups =
    detail.config.quickTagGroups && detail.config.quickTagGroups.length > 0
      ? detail.config.quickTagGroups
      : DEFAULT_QUICK_TAG_GROUPS;

  const filteredItems = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return detail.items.filter((item) => {
      const masks = item.maskRects ?? [];
      if (filter === "active" && item.excluded) return false;
      if (filter === "excluded" && !item.excluded) return false;
      if (filter === "masked" && masks.length === 0) return false;
      if (filter === "untagged" && !itemDisplayCaption(item)) return false;
      if (q) {
        return (
          item.sha256.toLowerCase().includes(q) ||
          item.groupFolder.toLowerCase().includes(q) ||
          itemDisplayCaption(item).toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [detail.items, filter, searchText]);

  const selectedSet = new Set(selectedShas);
  const targetBatchShas =
    selectMode && selectedShas.length > 0
      ? selectedShas
      : filteredItems.filter((item) => !item.excluded).map((item) => item.sha256);

  return (
    <div className="space-y-3">
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-2 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,.txt"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.currentTarget.files && e.currentTarget.files.length > 0) {
                  void onUploadSampleFiles(
                    e.currentTarget.files,
                    importForm.groupFolder.trim() || "default",
                  );
                  e.currentTarget.value = "";
                }
              }}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus className="h-3.5 w-3.5" />
              <span>{t("lora.gallery.importFiles")}</span>
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => setImportForm((prev) => ({ ...prev, open: true }))}
            >
              <FolderInput className="h-3.5 w-3.5" />
              <span>{t("lora.importPathsBtn")}</span>
            </Button>
            <Input
              value={importForm.groupFolder}
              onChange={(e) => {
                const groupFolder = e.currentTarget.value;
                setImportForm((prev) => ({ ...prev, groupFolder }));
              }}
              placeholder={t("lora.gallery.groupPlaceholder")}
              aria-label={t("lora.gallery.groupPlaceholder")}
              className="w-28 font-mono text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || detail.items.length === 0}
              onClick={() => void onAutoTag()}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>{t("lora.samples.tagIncremental")}</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || detail.items.length === 0}
              onClick={() => void onWatermarkScan()}
            >
              <ScanSearch className="h-3.5 w-3.5" />
              <span>{t("lora.mask.scanProject")}</span>
            </Button>
            <Button
              size="sm"
              variant={selectMode ? "primary" : "outline"}
              onClick={() => {
                setSelectMode((prev) => !prev);
                setSelectedShas([]);
              }}
            >
              <CheckSquare className="h-3.5 w-3.5" />
              <span>{t("lora.gallery.batchManage")}</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-xs">
              <Tag className="h-3.5 w-3.5 text-[var(--geist-blue)]" />
              <span>{t("lora.quickTags.title")}</span>
              <Badge variant="outline">
                {t("lora.quickTags.summaryBadge", {
                  groups: quickGroups.length,
                  tags: quickGroups.reduce((acc, g) => acc + g.tags.length, 0),
                })}
              </Badge>
            </CardTitle>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setQuickForm((prev) => ({ ...prev, open: !prev.open }))}
            >
              <Edit3 className="h-3.5 w-3.5" />
              <span>{t("lora.quickTags.editGroups")}</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2.5">
          {quickForm.open ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2 text-xs">
              <Input
                value={quickForm.name}
                onChange={(e) => {
                  const name = e.currentTarget.value;
                  setQuickForm((prev) => ({ ...prev, name }));
                }}
                placeholder={t("lora.quickTags.newGroupPlaceholder")}
                aria-label={t("lora.quickTags.groupName")}
                className="w-32"
              />
              <Input
                value={quickForm.tags}
                onChange={(e) => {
                  const tags = e.currentTarget.value;
                  setQuickForm((prev) => ({ ...prev, tags }));
                }}
                placeholder={t("lora.quickTags.addTagsPlaceholder")}
                aria-label={t("lora.quickTags.addTagsPlaceholder")}
                className="min-w-[180px] flex-1 font-mono"
              />
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !quickForm.name.trim() || !quickForm.tags.trim()}
                onClick={() => {
                  const tags = splitCaptionTags(quickForm.tags);
                  if (tags.length === 0) return;
                  const next = [
                    ...quickGroups.filter(
                      (g) => g.name.toLowerCase() !== quickForm.name.trim().toLowerCase(),
                    ),
                    { name: quickForm.name.trim(), tags },
                  ];
                  void onUpdateQuickGroups(next).then(() =>
                    setQuickForm({ open: false, name: "", tags: "" }),
                  );
                }}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("lora.quickTags.addGroup")}</span>
              </Button>
            </div>
          ) : null}

          <div className="flex flex-col gap-1.5">
            {quickGroups.map((group) => (
              <div key={group.name} className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="min-w-[68px] font-medium text-[var(--fg-secondary)]">
                  {group.name}:
                </span>
                {group.tags.map((tg) => (
                  <Button
                    key={`${group.name}-${tg}`}
                    size="sm"
                    variant="outline"
                    disabled={busy || targetBatchShas.length === 0}
                    onClick={() => void onBatchTag(targetBatchShas, [tg], [])}
                  >
                    <span className="font-mono">+{tg}</span>
                  </Button>
                ))}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {selectMode ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5 text-xs">
          <Badge variant="blue">
            {t("lora.gallery.batchSelectedBadge", { count: selectedShas.length })}
          </Badge>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              setSelectedShas(
                selectedShas.length === filteredItems.length
                  ? []
                  : filteredItems.map((i) => i.sha256),
              )
            }
          >
            {selectedShas.length === filteredItems.length
              ? t("lora.gallery.clearSelect")
              : t("lora.gallery.selectAll")}
          </Button>
          <Input
            value={batchForm.tags}
            onChange={(e) => {
              const tags = e.currentTarget.value;
              setBatchForm((prev) => ({ ...prev, tags }));
            }}
            placeholder={t("lora.gallery.batchTagsPlaceholder")}
            aria-label={t("lora.gallery.batchTagsPlaceholder")}
            className="w-44 font-mono"
          />
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || selectedShas.length === 0 || !batchForm.tags.trim()}
            onClick={() => {
              const parsed = splitCaptionTags(batchForm.tags);
              if (parsed.length === 0) return;
              void onBatchTag(selectedShas, parsed, []).then(() =>
                setBatchForm((prev) => ({ ...prev, tags: "" })),
              );
            }}
          >
            {t("lora.gallery.batchAddTags")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || selectedShas.length === 0 || !batchForm.tags.trim()}
            onClick={() => {
              const parsed = splitCaptionTags(batchForm.tags);
              if (parsed.length === 0) return;
              void onBatchTag(selectedShas, [], parsed).then(() =>
                setBatchForm((prev) => ({ ...prev, tags: "" })),
              );
            }}
          >
            {t("lora.gallery.batchRemoveTags")}
          </Button>
          <Input
            value={batchForm.from}
            onChange={(e) => {
              const from = e.currentTarget.value;
              setBatchForm((prev) => ({ ...prev, from }));
            }}
            placeholder={t("lora.replaceFrom")}
            aria-label={t("lora.replaceFrom")}
            className="w-28 font-mono"
          />
          <Input
            value={batchForm.to}
            onChange={(e) => {
              const to = e.currentTarget.value;
              setBatchForm((prev) => ({ ...prev, to }));
            }}
            placeholder={t("lora.replaceTo")}
            aria-label={t("lora.replaceTo")}
            className="w-28 font-mono"
          />
          <Button
            size="sm"
            variant="outline"
            disabled={
              busy || selectedShas.length === 0 || !batchForm.from.trim() || !batchForm.to.trim()
            }
            onClick={() =>
              void onBatchTag(
                selectedShas,
                [],
                [],
                batchForm.from.trim(),
                batchForm.to.trim(),
              ).then(() => setBatchForm((prev) => ({ ...prev, from: "", to: "" })))
            }
          >
            {t("lora.replaceBtn")}
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy || selectedShas.length === 0}
            onClick={() => setConfirmDeleteShas(selectedShas)}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{t("lora.gallery.removeSelected", { count: selectedShas.length })}</span>
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<LoraGalleryFilter>
          size="sm"
          value={filter}
          onValueChange={setFilter}
          aria-label={t("lora.gallery.title")}
          options={[
            { value: "all", label: `${t("lora.gallery.all")} (${detail.items.length})` },
            {
              value: "active",
              label: `${t("lora.gallery.auto")} (${detail.items.filter((i) => !i.excluded).length})`,
            },
            {
              value: "masked",
              label: `${t("lora.gallery.masked")} (${detail.items.filter((i) => (i.maskRects ?? []).length > 0).length})`,
            },
            {
              value: "untagged",
              label: `${t("lora.mask.reviewFilter")} (${detail.items.filter((i) => !itemDisplayCaption(i)).length})`,
            },
            {
              value: "excluded",
              label: `${t("lora.gallery.excluded")} (${detail.items.filter((i) => i.excluded).length})`,
            },
          ]}
        />
        <SearchInput
          value={searchText}
          onValueChange={setSearchText}
          placeholder={t("lora.searchSamples")}
          aria-label={t("lora.searchSamples")}
          className="w-60"
        />
      </div>

      {filteredItems.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-hairline)] p-8 text-center text-xs text-[var(--fg-muted)]">
          {detail.items.length === 0 ? t("lora.gallery.emptyDir") : t("lora.gallery.emptyFilter")}
        </div>
      ) : (
        <div className="lora-gallery-grid">
          {filteredItems.map((item) => {
            const isSelected = selectedSet.has(item.sha256);
            const caption = itemDisplayCaption(item);
            const maskCount = (item.maskRects ?? []).length;
            return (
              <article
                key={item.sha256}
                data-excluded={item.excluded ? "true" : "false"}
                data-selected={isSelected ? "true" : "false"}
                className="lora-sample-card"
              >
                <div
                  role="button"
                  tabIndex={0}
                  aria-label={item.sha256.slice(0, 12)}
                  className="lora-sample-card__media block text-left"
                  onClick={() => {
                    if (selectMode) {
                      setSelectedShas((prev) =>
                        prev.includes(item.sha256)
                          ? prev.filter((x) => x !== item.sha256)
                          : [...prev, item.sha256],
                      );
                    } else {
                      onOpenItemModal(item.sha256);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      if (selectMode) {
                        setSelectedShas((prev) =>
                          prev.includes(item.sha256)
                            ? prev.filter((x) => x !== item.sha256)
                            : [...prev, item.sha256],
                        );
                      } else {
                        onOpenItemModal(item.sha256);
                      }
                    }
                  }}
                >
                  <SafeImage
                    sha256={item.sha256}
                    variant="thumb"
                    safety={item.safety}
                    allowReveal
                    presentation="compact"
                    alt={item.sha256.slice(0, 10)}
                    loading="lazy"
                    className="lora-sample-card__img"
                  />
                  <div className="absolute top-1.5 right-1.5 z-10 flex items-center gap-1">
                    {maskCount > 0 ? (
                      <Badge variant="amber">
                        {t("lora.gallery.maskBadge", { count: maskCount })}
                      </Badge>
                    ) : null}
                    {item.captionOverride ? (
                      <Badge variant="green">{t("lora.gallery.manualBadge")}</Badge>
                    ) : null}
                  </div>
                </div>
                <div className="lora-sample-card__body">
                  <div className="flex items-center justify-between gap-1 font-mono text-[10px] text-[var(--fg-muted)]">
                    <span className="truncate">{item.groupFolder || "default"}</span>
                    <span>
                      {item.width}×{item.height}
                    </span>
                  </div>
                  <p className="line-clamp-2 min-h-[2rem] font-mono text-[11px] text-[var(--fg-secondary)]">
                    {caption || t("lora.editor.noTags")}
                  </p>
                  <div className="flex items-center justify-between gap-1 pt-0.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void onToggleExclude(item)}
                    >
                      <EyeOff className="h-3 w-3" />
                      <span>
                        {item.excluded ? t("lora.gallery.restore") : t("lora.gallery.exclude")}
                      </span>
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t("lora.gallery.removeTip")}
                      onClick={() => setConfirmDeleteShas([item.sha256])}
                    >
                      <Trash2 className="h-3 w-3 text-[var(--geist-red)]" />
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Dialog
        open={importForm.open}
        onOpenChange={(open) => setImportForm((prev) => ({ ...prev, open }))}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("lora.importPathsBtn")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2.5 text-xs">
            <textarea
              rows={3}
              value={importForm.rawPaths}
              onChange={(e) => {
                const rawPaths = e.currentTarget.value;
                setImportForm((prev) => ({ ...prev, rawPaths }));
              }}
              placeholder="/datasets/raw_folder"
              aria-label={t("lora.importPathsBtn")}
              className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2 font-mono text-xs"
            />
            <textarea
              rows={2}
              value={importForm.rawShas}
              onChange={(e) => {
                const rawShas = e.currentTarget.value;
                setImportForm((prev) => ({ ...prev, rawShas }));
              }}
              placeholder="sha256"
              aria-label="SHA-256"
              className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2 font-mono text-xs"
            />
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setImportForm((prev) => ({ ...prev, open: false }))}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || (!importForm.rawPaths.trim() && !importForm.rawShas.trim())}
              onClick={() => {
                const paths = importForm.rawPaths
                  .split(/\r?\n/)
                  .map((l) => l.trim())
                  .filter(Boolean);
                const shas = importForm.rawShas
                  .split(/[\s,]+/)
                  .map((s) => s.trim())
                  .filter((s) => s.length >= 16);
                void onImportPathsAndShas(
                  paths,
                  shas,
                  importForm.groupFolder.trim() || "default",
                ).then(() =>
                  setImportForm((prev) => ({ ...prev, open: false, rawPaths: "", rawShas: "" })),
                );
              }}
            >
              {t("common.add")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDeleteShas !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeleteShas(null);
        }}
        title={t("lora.gallery.deleteTitle")}
        description={
          confirmDeleteShas && confirmDeleteShas.length > 1
            ? t("lora.gallery.deleteBatchDesc", {
                count: confirmDeleteShas.length,
                preview: confirmDeleteShas
                  .slice(0, 3)
                  .map((s) => s.slice(0, 8))
                  .join(", "),
              })
            : t("lora.gallery.deleteSingleDesc", {
                name: confirmDeleteShas?.[0]?.slice(0, 10) ?? "",
              })
        }
        confirmLabel={t("lora.gallery.confirmRemove")}
        variant="destructive"
        busy={busy}
        onConfirm={() => {
          if (!confirmDeleteShas) return;
          const targets = confirmDeleteShas;
          setConfirmDeleteShas(null);
          void onDeleteItems(targets).then(() =>
            setSelectedShas((prev) => prev.filter((s) => !targets.includes(s))),
          );
        }}
      />
    </div>
  );
}
