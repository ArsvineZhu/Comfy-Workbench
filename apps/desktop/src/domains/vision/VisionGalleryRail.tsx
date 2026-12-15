import { useRef, useState } from "react";
import {
  Check,
  CheckSquare,
  FolderInput,
  ImagePlus,
  Images,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { AssetSummary, MediaPolicyMode } from "@comfy-workbench/protocol";
import { useI18n } from "../../infra/i18n";
import { useOpMutation, useOpQuery } from "../../infra/query";
import {
  ActionTip,
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  SafeImage,
  SearchInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from "../../ui";
import { ORIGIN_FILTERS, shortSha, splitTagList } from "./visionTypes";

export interface VisionGalleryRailProps {
  readonly items: readonly AssetSummary[];
  readonly selectedSha: string | null;
  readonly tagFilter: string;
  readonly originFilter: string;
  readonly policyMode: MediaPolicyMode;
  readonly revealedShas: ReadonlySet<string>;
  readonly galleryPickerOpen: boolean;
  readonly importDialogOpen: boolean;
  readonly busy: boolean;
  readonly onGalleryPickerOpenChange: (open: boolean) => void;
  readonly onImportDialogOpenChange: (open: boolean) => void;
  readonly onSelectSha: (sha256: string) => void;
  readonly onTagFilterChange: (value: string) => void;
  readonly onOriginFilterChange: (value: string) => void;
  readonly onUploadFiles: (files: FileList | readonly File[]) => Promise<void>;
  readonly onImportPaths: (paths: string[], originKind: string) => Promise<void>;
  readonly onDeleteAsset: (sha256: string, deleteBlob: boolean) => Promise<void>;
  readonly onPurgeOrphans: () => Promise<void>;
  readonly onBatchTags: (
    sha256s: string[],
    addTags: string[],
    removeTags: string[],
  ) => Promise<void>;
  readonly onBatchNsfwScan: (sha256s: string[], usePixai: boolean) => Promise<void>;
}

export function VisionGalleryRail({
  items,
  selectedSha,
  tagFilter,
  originFilter,
  policyMode,
  revealedShas,
  galleryPickerOpen,
  importDialogOpen,
  busy,
  onGalleryPickerOpenChange,
  onImportDialogOpenChange,
  onSelectSha,
  onTagFilterChange,
  onOriginFilterChange,
  onUploadFiles,
  onImportPaths,
  onDeleteAsset,
  onPurgeOrphans,
  onBatchTags,
  onBatchNsfwScan,
}: VisionGalleryRailProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [multiSelect, setMultiSelect] = useState(false);
  const [checkedShas, setCheckedShas] = useState<string[]>([]);
  const [batchTagText, setBatchTagText] = useState("");
  const [batchUsePixai, setBatchUsePixai] = useState(false);
  const [pathDraft, setPathDraft] = useState({ rawPaths: "", originKind: "imported" });
  const [deleteState, setDeleteState] = useState<{ sha: string | null; deleteBlob: boolean }>({
    sha: null,
    deleteBlob: false,
  });
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);

  const studioMediaQuery = useOpQuery(
    "assets.studioMedia.list",
    {},
    { enabled: galleryPickerOpen },
  );
  const syncStudioMut = useOpMutation("assets.syncStudioMedia", {
    invalidateDomains: ["assets"],
  });

  const checkedSet = new Set(checkedShas);

  const toggleChecked = (sha: string) => {
    setCheckedShas((prev) =>
      prev.includes(sha) ? prev.filter((item) => item !== sha) : [...prev, sha],
    );
  };

  const handleBatchApply = async (mode: "add" | "remove") => {
    if (checkedShas.length === 0) return;
    const parsed = splitTagList(batchTagText);
    if (parsed.length === 0) return;
    await onBatchTags(checkedShas, mode === "add" ? parsed : [], mode === "remove" ? parsed : []);
    setBatchTagText("");
  };

  const handleConfirmImportPaths = async () => {
    const paths = pathDraft.rawPaths
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (paths.length === 0) return;
    await onImportPaths(paths, pathDraft.originKind);
    setPathDraft((prev) => ({ ...prev, rawPaths: "" }));
    onImportDialogOpenChange(false);
  };

  const safetyBySha = new Map(items.map((a) => [a.sha256, a.safety]));
  const studioPickerItems = (studioMediaQuery.data?.items ?? [])
    .filter((m): m is typeof m & { sha256: string } => Boolean(m.sha256))
    .map((m) => ({
      sha256: m.sha256,
      label: m.name || m.relPath,
      safety: safetyBySha.get(m.sha256),
    }));

  const mergedPickerEntries = [
    ...items.map((a) => ({
      sha256: a.sha256,
      label: `${a.width}×${a.height}`,
      safety: a.safety,
    })),
    ...studioPickerItems,
  ].filter((entry, idx, arr) => arr.findIndex((x) => x.sha256 === entry.sha256) === idx);

  return (
    <aside className="vision-rail">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.currentTarget.files && e.currentTarget.files.length > 0) {
            void onUploadFiles(e.currentTarget.files);
            e.currentTarget.value = "";
          }
        }}
      />

      <div className="vision-rail__controls">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus className="h-3.5 w-3.5" />
            <span>{t("vision.pickImages")}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => onImportDialogOpenChange(true)}
          >
            <FolderInput className="h-3.5 w-3.5" />
            <span>{t("vision.importPathBtn")}</span>
          </Button>
          <Button
            size="sm"
            variant={multiSelect ? "secondary" : "outline"}
            onClick={() => {
              setMultiSelect((prev) => !prev);
              setCheckedShas([]);
            }}
          >
            <CheckSquare className="h-3.5 w-3.5" />
            <span>{t("vision.batchSelect")}</span>
          </Button>
        </div>

        <SearchInput
          value={tagFilter}
          onValueChange={onTagFilterChange}
          placeholder={t("vision.filterTagPlaceholder")}
          aria-label={t("vision.filterTagPlaceholder")}
        />

        <div className="flex items-center justify-between gap-2">
          <Select value={originFilter} onValueChange={onOriginFilterChange}>
            <SelectTrigger aria-label={t("vision.filterOriginAria")} className="flex-1">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ORIGIN_FILTERS.map((kind) => (
                <SelectItem key={kind} value={kind}>
                  {kind === "all" ? t("vision.filterAllOrigins") : kind}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <ActionTip text={t("vision.batchPurge")}>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label={t("vision.batchPurge")}
              onClick={() => setPurgeConfirmOpen(true)}
            >
              <Sparkles className="h-3.5 w-3.5" />
            </Button>
          </ActionTip>
        </div>
      </div>

      {multiSelect ? (
        <div className="vision-rail__batch-box">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">
              {checkedShas.length} / {items.length}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setCheckedShas(
                  checkedShas.length === items.length ? [] : items.map((a) => a.sha256),
                )
              }
            >
              {t("vision.batchSelect")}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || checkedShas.length === 0}
              onClick={() => void onBatchNsfwScan(checkedShas, batchUsePixai)}
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              <span>{t("vision.batchScanNsfw")}</span>
            </Button>
            <div className="inline-flex items-center gap-1 text-[11px] text-[var(--fg-secondary)]">
              <Switch
                checked={batchUsePixai}
                onCheckedChange={setBatchUsePixai}
                aria-label={t("vision.nsfwDeepScan")}
              />
              <span>PixAI</span>
            </div>
          </div>
          <Input
            value={batchTagText}
            onChange={(e) => setBatchTagText(e.currentTarget.value)}
            placeholder={t("vision.batchPlaceholder")}
            aria-label={t("vision.batchAria")}
          />
          <div className="flex flex-wrap items-center gap-1">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || checkedShas.length === 0 || !batchTagText.trim()}
              onClick={() => void handleBatchApply("add")}
            >
              {t("common.add")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || checkedShas.length === 0 || !batchTagText.trim()}
              onClick={() => void handleBatchApply("remove")}
            >
              {t("common.delete")}
            </Button>
          </div>
        </div>
      ) : null}

      {items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--fg-muted)]">
          <p className="font-medium text-[var(--fg-secondary)]">{t("vision.emptyTitle")}</p>
          <Button size="sm" variant="outline" onClick={() => fileInputRef.current?.click()}>
            {t("vision.emptyImport")}
          </Button>
        </div>
      ) : (
        <div className="vision-rail__grid" role="listbox" aria-label={t("vision.savedAssets")}>
          {items.map((item) => {
            const isSelected = item.sha256 === selectedSha;
            const isChecked = checkedSet.has(item.sha256);
            return (
              <div
                key={item.sha256}
                role="option"
                tabIndex={0}
                aria-selected={isSelected}
                data-selected={isSelected ? "true" : "false"}
                className="vision-thumb-card group"
                onClick={() =>
                  multiSelect ? toggleChecked(item.sha256) : onSelectSha(item.sha256)
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (multiSelect) toggleChecked(item.sha256);
                    else onSelectSha(item.sha256);
                  }
                }}
              >
                <div className="vision-thumb-card__media">
                  {multiSelect ? (
                    <span
                      className="vision-thumb-card__check"
                      data-checked={isChecked ? "true" : "false"}
                    >
                      {isChecked ? <Check className="h-3 w-3" /> : null}
                    </span>
                  ) : null}
                  {item.blobMissing ? (
                    <div className="flex h-full w-full items-center justify-center text-[11px] text-[var(--geist-red)]">
                      !
                    </div>
                  ) : (
                    <SafeImage
                      sha256={item.sha256}
                      variant="thumb"
                      safety={item.safety}
                      policy={revealedShas.has(item.sha256) ? "show" : policyMode}
                      allowReveal
                      presentation="compact"
                      alt={shortSha(item.sha256)}
                      loading="lazy"
                      className="vision-thumb-card__img"
                    />
                  )}
                  <button
                    type="button"
                    aria-label={t("vision.inspector.deleteAsset")}
                    className="absolute top-1.5 right-1.5 z-10 hidden h-6 w-6 items-center justify-center rounded bg-[var(--glass-bg)] text-[var(--fg-secondary)] hover:text-[var(--geist-red)] group-hover:inline-flex"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteState({ sha: item.sha256, deleteBlob: false });
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="vision-thumb-card__meta">
                  <span className="truncate">{shortSha(item.sha256, 8)}</span>
                  <span className="text-[10px] text-[var(--fg-muted)]">
                    {item.width}×{item.height}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={galleryPickerOpen} onOpenChange={onGalleryPickerOpenChange}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Images className="h-4 w-4 text-[var(--geist-blue)]" />
              <span>{t("vision.galleryTitle")}</span>
            </DialogTitle>
            <DialogDescription>{t("vision.savedAssets")}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-between gap-2 pb-1">
            <Badge variant="outline">{mergedPickerEntries.length}</Badge>
            <Button
              size="sm"
              variant="secondary"
              disabled={syncStudioMut.isPending}
              onClick={() => syncStudioMut.mutate({ ingest: true })}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${syncStudioMut.isPending ? "animate-spin" : ""}`}
              />
              <span>{t("vision.syncStudio")}</span>
            </Button>
          </div>
          <div className="grid max-h-[52vh] grid-cols-3 gap-2.5 overflow-y-auto sm:grid-cols-4">
            {mergedPickerEntries.map((entry) => (
              <button
                key={entry.sha256}
                type="button"
                aria-label={entry.label}
                className="vision-thumb-card"
                data-selected={entry.sha256 === selectedSha ? "true" : "false"}
                onClick={() => {
                  onSelectSha(entry.sha256);
                  onGalleryPickerOpenChange(false);
                }}
              >
                <div className="vision-thumb-card__media">
                  <SafeImage
                    sha256={entry.sha256}
                    variant="thumb"
                    safety={entry.safety}
                    policy={revealedShas.has(entry.sha256) ? "show" : policyMode}
                    allowReveal={false}
                    presentation="compact"
                    alt={entry.label}
                    className="vision-thumb-card__img"
                  />
                </div>
                <div className="vision-thumb-card__meta">
                  <span className="truncate">{entry.label}</span>
                </div>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={importDialogOpen} onOpenChange={onImportDialogOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("vision.importPathTitle")}</DialogTitle>
            <DialogDescription>{t("vision.tip")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-xs">
            <textarea
              rows={4}
              value={pathDraft.rawPaths}
              onChange={(e) => {
                const val = e.currentTarget.value;
                setPathDraft((prev) => ({ ...prev, rawPaths: val }));
              }}
              placeholder="/path/to/image.png"
              aria-label={t("vision.importPathTitle")}
              className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2 font-mono text-xs text-[var(--fg-primary)]"
            />
            <div className="flex items-center justify-between gap-2">
              <Select
                value={pathDraft.originKind}
                onValueChange={(val) => setPathDraft((prev) => ({ ...prev, originKind: val }))}
              >
                <SelectTrigger aria-label={t("vision.filterOriginAria")} className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="imported">{t("vision.originImported")}</SelectItem>
                  <SelectItem value="generated">{t("vision.originGenerated")}</SelectItem>
                  <SelectItem value="vision">{t("vision.originVision")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onImportDialogOpenChange(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !pathDraft.rawPaths.trim()}
              onClick={() => void handleConfirmImportPaths()}
            >
              {t("vision.importPathBtn")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteState.sha !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteState({ sha: null, deleteBlob: false });
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("vision.inspector.deleteAsset")}</DialogTitle>
            <DialogDescription>
              {deleteState.sha ? shortSha(deleteState.sha, 16) : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <Switch
              checked={deleteState.deleteBlob}
              onCheckedChange={(checked) =>
                setDeleteState((prev) => ({ ...prev, deleteBlob: checked }))
              }
              aria-label={t("vision.deleteAlsoBlob")}
            />
            <span>{t("vision.deleteAlsoBlob")}</span>
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setDeleteState({ sha: null, deleteBlob: false })}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (!deleteState.sha) return;
                const target = deleteState.sha;
                const withBlob = deleteState.deleteBlob;
                setDeleteState({ sha: null, deleteBlob: false });
                void onDeleteAsset(target, withBlob);
              }}
            >
              {t("common.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={purgeConfirmOpen}
        onOpenChange={setPurgeConfirmOpen}
        title={t("vision.batchPurge")}
        description={t("vision.batchPurgeDesc")}
        confirmLabel={t("vision.batchPurge")}
        variant="primary"
        busy={busy}
        onConfirm={() => {
          void onPurgeOrphans().then(() => setPurgeConfirmOpen(false));
        }}
      />
    </aside>
  );
}
