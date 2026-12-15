import { useMemo, useState, type DragEvent } from "react";
import {
  Archive,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Copy,
  Folder,
  FolderPlus,
  Layers,
  MoreHorizontal,
  Pencil,
  Plus,
  Settings2,
  Trash2,
  Users,
} from "lucide-react";
import type {
  CollectionSummary,
  PromptCollection,
  PromptScene,
  SceneFolder,
} from "@comfy-workbench/protocol";
import {
  Button,
  CompactSearchInput,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Disclosure,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  SearchInput,
  cn,
} from "../../../ui";
import { mintStudioId, updateSceneInCollection } from "../model/studioDocument";
import { shortModelLabel, useStudioText } from "../model/studioText";

const SCENE_DRAG_MIME = "application/x-comfy-studio-scene";
const EMPTY_FOLDERS: readonly SceneFolder[] = [];

export interface CollectionHierarchyRailProps {
  readonly collections: readonly CollectionSummary[];
  readonly activeCollection: PromptCollection | null;
  readonly saving: boolean;
  readonly onSelectCollection: (id: string) => void;
  readonly onCreateCollection: () => void;
  readonly onDuplicateCollection: () => void;
  readonly onOpenSwapCharacter: () => void;
  readonly onDeleteCollection: (id: string) => void;
  readonly onChangeCollection: (updater: (cur: PromptCollection) => PromptCollection) => void;
  readonly onSelectScene: (sceneId: string) => void;
  readonly onAddScene: (folderId?: string) => void;
  readonly onDuplicateScene: (sceneId: string) => void;
  readonly onDeleteScene: (sceneId: string) => void;
  readonly onReorderScene: (sceneId: string, direction: -1 | 1) => void;
  readonly onOpenSharedDrawer: () => void;
  readonly onOpenPresets: () => void;
  readonly onOpenBundle: () => void;
}

export function CollectionHierarchyRail({
  collections,
  activeCollection,
  saving,
  onSelectCollection,
  onCreateCollection,
  onDuplicateCollection,
  onOpenSwapCharacter,
  onDeleteCollection,
  onChangeCollection,
  onSelectScene,
  onAddScene,
  onDuplicateScene,
  onDeleteScene,
  onReorderScene,
  onOpenSharedDrawer,
  onOpenPresets,
  onOpenBundle,
}: CollectionHierarchyRailProps): React.JSX.Element {
  const { t } = useStudioText();
  const [collectionQuery, setCollectionQuery] = useState("");
  const [sceneQuery, setSceneQuery] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<CollectionSummary | null>(null);
  const [folderModal, setFolderModal] = useState<{
    readonly existing?: SceneFolder;
    readonly draftTitle: string;
  } | null>(null);
  const [draggedSceneId, setDraggedSceneId] = useState<string | null>(null);
  const [dropFolderId, setDropFolderId] = useState<string | null | undefined>(undefined);

  const filteredCollections = useMemo(() => {
    const q = collectionQuery.trim().toLowerCase();
    if (!q) return collections;
    return collections.filter(
      (col) =>
        col.title.toLowerCase().includes(q) ||
        (col.workflowName ?? "").toLowerCase().includes(q) ||
        (col.characterLora ?? "").toLowerCase().includes(q),
    );
  }, [collectionQuery, collections]);

  const folders = activeCollection?.sceneFolders ?? EMPTY_FOLDERS;
  const scenesByFolder = useMemo(() => {
    const map = new Map<string | null, PromptScene[]>();
    if (!activeCollection) return map;
    const q = sceneQuery.trim().toLowerCase();
    const folderTitleById = new Map(folders.map((f) => [f.id, f.title.toLowerCase()]));
    for (const scene of activeCollection.scenes) {
      const fId = scene.folderId && folderTitleById.has(scene.folderId) ? scene.folderId : null;
      if (q) {
        const matchesScene = scene.title.toLowerCase().includes(q);
        const matchesFolder = fId ? (folderTitleById.get(fId) ?? "").includes(q) : false;
        if (!matchesScene && !matchesFolder) continue;
      }
      const bucket = map.get(fId);
      if (bucket) bucket.push(scene);
      else map.set(fId, [scene]);
    }
    return map;
  }, [activeCollection, folders, sceneQuery]);

  const commitFolderSave = () => {
    if (!folderModal) return;
    const cleanTitle = folderModal.draftTitle.trim();
    if (!cleanTitle) return;
    const existing = folderModal.existing;
    onChangeCollection((cur) => {
      const curFolders = cur.sceneFolders ?? [];
      if (existing) {
        return {
          ...cur,
          sceneFolders: curFolders.map((f) =>
            f.id === existing.id ? { ...f, title: cleanTitle } : f,
          ),
        };
      }
      return {
        ...cur,
        sceneFolders: [...curFolders, { id: mintStudioId("fld"), title: cleanTitle }],
      };
    });
    setFolderModal(null);
  };

  const dissolveFolder = (folderId: string) => {
    onChangeCollection((cur) => ({
      ...cur,
      sceneFolders: (cur.sceneFolders ?? []).filter((f) => f.id !== folderId),
      scenes: cur.scenes.map((sc) => {
        if (sc.folderId !== folderId) return sc;
        const { folderId: _removed, ...withoutFolder } = sc;
        return withoutFolder;
      }),
    }));
  };

  const assignSceneFolder = (sceneId: string, targetFolderId: string | null) => {
    onChangeCollection((cur) =>
      updateSceneInCollection(cur, sceneId, (sc) => {
        if (targetFolderId) return { ...sc, folderId: targetFolderId };
        const { folderId: _removed, ...withoutFolder } = sc;
        return withoutFolder;
      }),
    );
  };

  const makeFolderDropHandlers = (folderId: string | null) => ({
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!draggedSceneId || !event.dataTransfer.types.includes(SCENE_DRAG_MIME)) return;
      event.preventDefault();
      setDropFolderId(folderId);
    },
    onDragLeave: () => {
      setDropFolderId((cur) => (cur === folderId ? undefined : cur));
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      const id = event.dataTransfer.getData(SCENE_DRAG_MIME) || draggedSceneId;
      if (!id) return;
      event.preventDefault();
      assignSceneFolder(id, folderId);
      setDraggedSceneId(null);
      setDropFolderId(undefined);
    },
  });

  const renderSceneRow = (scene: PromptScene, indexInGroup: number, groupLength: number) => {
    const active = activeCollection?.activeSceneId === scene.id;
    const totalScenes = activeCollection?.scenes.length ?? 1;

    return (
      <li
        key={scene.id}
        className={cn(
          "studio-rail-scene",
          active && "studio-rail-scene--active",
          draggedSceneId === scene.id && "opacity-50",
        )}
      >
        <button
          type="button"
          draggable={folders.length > 0}
          aria-current={active ? "true" : undefined}
          onClick={() => onSelectScene(scene.id)}
          onDragStart={(e) => {
            e.dataTransfer.setData(SCENE_DRAG_MIME, scene.id);
            e.dataTransfer.effectAllowed = "move";
            setDraggedSceneId(scene.id);
          }}
          onDragEnd={() => {
            setDraggedSceneId(null);
            setDropFolderId(undefined);
          }}
          className="studio-rail-scene__btn"
        >
          <span className="truncate">{scene.title}</span>
          <span className="studio-rail-scene__meta">{scene.sections.length}</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("studio.sceneMenu", { name: scene.title })}
              className="studio-icon-btn studio-icon-btn--compact"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {indexInGroup > 0 ? (
              <DropdownMenuItem onSelect={() => onReorderScene(scene.id, -1)}>
                <ArrowUp className="h-3.5 w-3.5" />
                <span>{t("studio.moveGroupUp")}</span>
              </DropdownMenuItem>
            ) : null}
            {indexInGroup < groupLength - 1 ? (
              <DropdownMenuItem onSelect={() => onReorderScene(scene.id, 1)}>
                <ArrowDown className="h-3.5 w-3.5" />
                <span>{t("studio.moveGroupDown")}</span>
              </DropdownMenuItem>
            ) : null}
            {folders.length > 0 && scene.folderId ? (
              <DropdownMenuItem onSelect={() => assignSceneFolder(scene.id, null)}>
                <Folder className="h-3.5 w-3.5" />
                <span>{t("studio.unfiledScenes")}</span>
              </DropdownMenuItem>
            ) : null}
            {folders
              .filter((f) => f.id !== scene.folderId)
              .map((f) => (
                <DropdownMenuItem key={f.id} onSelect={() => assignSceneFolder(scene.id, f.id)}>
                  <Folder className="h-3.5 w-3.5" />
                  <span>{f.title}</span>
                </DropdownMenuItem>
              ))}
            <DropdownMenuItem onSelect={() => onDuplicateScene(scene.id)}>
              <Copy className="h-3.5 w-3.5" />
              <span>{t("studio.duplicateScene")}</span>
            </DropdownMenuItem>
            {totalScenes > 1 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => onDeleteScene(scene.id)}
                  className="studio-menu-item--danger"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{t("studio.deleteScene")}</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
    );
  };

  const unfiledScenes = scenesByFolder.get(null) ?? [];

  return (
    <div aria-label={t("studio.collectionsScenes")} className="studio-rail">
      <div className="studio-navigation-row studio-collection-actions studio-rail__top">
        <Button
          size="sm"
          variant="secondary"
          onClick={onCreateCollection}
          className="studio-collection-actions__create studio-rail__new-btn"
        >
          <FolderPlus className="h-3.5 w-3.5" />
          <span className="studio-collection-actions__create-label truncate">
            {t("studio.newCollection")}
          </span>
        </Button>
        <div className="studio-collection-actions__search">
          <CompactSearchInput
            value={collectionQuery}
            onValueChange={setCollectionQuery}
            label={t("studio.filterCollections")}
          />
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          onClick={onOpenPresets}
          aria-label={t("studio.basePreset")}
          title={t("studio.basePreset")}
        >
          <BookOpen className="h-3.5 w-3.5" />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          onClick={onOpenBundle}
          aria-label={t("studio.importExport")}
          title={t("studio.importExport")}
        >
          <Archive className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="studio-rail__body">
        <div className="studio-rail__collections">
          {filteredCollections.map((col) => {
            const active = activeCollection?.id === col.id;
            return (
              <div
                key={col.id}
                className={cn("studio-rail-collection", active && "studio-rail-collection--active")}
              >
                <button
                  type="button"
                  onClick={() => onSelectCollection(col.id)}
                  className="studio-rail-collection__btn"
                >
                  <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{col.title}</span>
                    {col.characterLora ? (
                      <span className="studio-rail-collection__lora">
                        {shortModelLabel(col.characterLora)}
                      </span>
                    ) : null}
                  </span>
                </button>
                <span className="studio-rail-collection__count">{col.sceneCount}</span>
                {active ? (
                  <button
                    type="button"
                    onClick={onOpenSharedDrawer}
                    aria-label={t("studio.collectionSettings")}
                    title={t("studio.collectionSettings")}
                    className="studio-icon-btn studio-icon-btn--compact"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                  </button>
                ) : null}
                {active && collections.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(col)}
                    aria-label={t("studio.deleteCollection")}
                    title={t("studio.deleteCollection")}
                    className="studio-icon-btn studio-icon-btn--compact studio-icon-btn--danger"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
        {activeCollection ? (
          <div className="studio-rail__scenes-section">
            <div className="studio-rail__scenes-head">
              <span className="studio-rail__scenes-title">
                {t("studio.scenesPrefix")}
                {activeCollection.scenes.length}){saving ? ` · ${t("studio.saving")}` : ""}
              </span>
              <div className="studio-rail__scenes-actions">
                <button
                  type="button"
                  onClick={onOpenSwapCharacter}
                  aria-label={t("studio.swapCollectionAction")}
                  title={t("studio.swapCollectionAction")}
                  className="studio-icon-btn studio-icon-btn--compact"
                >
                  <Users className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={onDuplicateCollection}
                  aria-label={t("studio.duplicateCollection")}
                  title={t("studio.duplicateCollection")}
                  className="studio-icon-btn studio-icon-btn--compact"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setFolderModal({ draftTitle: "" })}
                  aria-label={t("studio.newSceneFolder")}
                  title={t("studio.newSceneFolder")}
                  className="studio-icon-btn studio-icon-btn--compact"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onAddScene()}
                  aria-label={t("studio.newScene")}
                  title={t("studio.newScene")}
                  className="studio-icon-btn studio-icon-btn--compact"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            {activeCollection.scenes.length > 4 || folders.length > 0 ? (
              <SearchInput
                value={sceneQuery}
                onValueChange={setSceneQuery}
                placeholder={t("studio.findScenes")}
              />
            ) : null}
            {folders.map((folder) => {
              const folderScenes = scenesByFolder.get(folder.id) ?? [];
              return (
                <div
                  key={folder.id}
                  {...makeFolderDropHandlers(folder.id)}
                  className={cn(
                    "studio-rail-folder",
                    dropFolderId === folder.id && "studio-rail-folder--drop",
                  )}
                >
                  <Disclosure
                    defaultOpen
                    title={
                      <span className="studio-rail-folder__title">
                        <Folder className="h-3 w-3 shrink-0" />
                        <span className="truncate">{folder.title}</span>
                      </span>
                    }
                    badge={<span className="font-mono text-[10px]">{folderScenes.length}</span>}
                    action={
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => onAddScene(folder.id)}
                          aria-label={t("studio.newSceneInFolderAria", { folder: folder.title })}
                          className="studio-icon-btn studio-icon-btn--compact"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              aria-label={t("studio.sceneFolderMenu", { name: folder.title })}
                              className="studio-icon-btn studio-icon-btn--compact"
                            >
                              <MoreHorizontal className="h-3 w-3" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onSelect={() =>
                                setFolderModal({ existing: folder, draftTitle: folder.title })
                              }
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              <span>{t("studio.renameSceneFolder")}</span>
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onSelect={() => dissolveFolder(folder.id)}
                              className="studio-menu-item--danger"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>{t("studio.dissolveSceneFolder")}</span>
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    }
                  >
                    {folderScenes.length === 0 ? (
                      <div className="studio-empty-hint px-2 py-1">
                        {t("studio.emptySceneFolder")}
                      </div>
                    ) : (
                      <ul className="studio-rail__scene-list">
                        {folderScenes.map((sc, idx) =>
                          renderSceneRow(sc, idx, folderScenes.length),
                        )}
                      </ul>
                    )}
                  </Disclosure>
                </div>
              );
            })}
            <div
              {...makeFolderDropHandlers(null)}
              className={cn(
                "studio-rail-unfiled",
                dropFolderId === null && "studio-rail-folder--drop",
              )}
            >
              {folders.length > 0 && unfiledScenes.length > 0 ? (
                <div className="studio-rail__unfiled-label">{t("studio.unfiledScenes")}</div>
              ) : null}
              <ul className="studio-rail__scene-list">
                {unfiledScenes.map((sc, idx) => renderSceneRow(sc, idx, unfiledScenes.length))}
              </ul>
            </div>
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t("studio.deleteCollection")}
        description={deleteTarget ? deleteTarget.title : ""}
        confirmLabel={t("common.delete")}
        onConfirm={() => {
          if (deleteTarget) {
            onDeleteCollection(deleteTarget.id);
            setDeleteTarget(null);
          }
        }}
      />
      <Dialog
        open={folderModal !== null}
        onOpenChange={(open) => {
          if (!open) setFolderModal(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {folderModal?.existing ? t("studio.renameSceneFolder") : t("studio.newSceneFolder")}
            </DialogTitle>
          </DialogHeader>
          <div className="py-2">
            <Input
              value={folderModal?.draftTitle ?? ""}
              onChange={(e) =>
                setFolderModal((cur) => (cur ? { ...cur, draftTitle: e.target.value } : null))
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") commitFolderSave();
              }}
              placeholder={t("studio.sceneFolderName")}
              aria-label={t("studio.sceneFolderName")}
            />
          </div>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setFolderModal(null)}>
              {t("common.cancel")}
            </Button>
            <Button size="sm" variant="primary" onClick={commitFolderSave}>
              {t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
