import { useId, useRef, useState, type DragEvent } from "react";
import { Copy, Ellipsis, Folder, FolderPlus, Pencil, Plus, Tag, Trash2, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Disclosure } from "@/components/ui/disclosure";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { CompactSearchInput } from "@/components/ui/search-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import type { PromptCollection, PromptScene, SceneFolder } from "@/studio/contracts/document";
import { createUuid, nowIso, updateSceneInCollection } from "@/studio/document/model";

interface CollectionScenesProps {
  collection: PromptCollection;
  onChange: (updater: (collection: PromptCollection) => PromptCollection) => void;
  onSelectScene: (id: string) => void;
  onAddScene: (folderId?: string) => void;
  onDuplicateScene: (id: string) => void;
  onDeleteScene: (id: string) => void;
  onDuplicateCollection: () => void;
  onOpenSwapCharacter: () => void;
}

type Editor = { kind: "folder"; folder?: SceneFolder } | { kind: "scene"; id: string };
const UNFILED = "__unfiled__";
const SCENE_DRAG_TYPE = "application/x-comfy-workbench-scene";

export function CollectionScenes({
  collection, onChange, onSelectScene, onAddScene, onDuplicateScene, onDeleteScene,
  onDuplicateCollection, onOpenSwapCharacter,
}: CollectionScenesProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [editor, setEditor] = useState<Editor | null>(null);
  const [dragSceneId, setDragSceneId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>();
  const [moveAnnouncement, setMoveAnnouncement] = useState("");
  const sectionId = useId();
  const returnFocus = useRef<HTMLElement | null>(null);
  const folders = collection.sceneFolders ?? [];
  const draggedScene = collection.scenes.find((scene) => scene.id === dragSceneId);
  const tags = new Map<string, string>();
  for (const scene of collection.scenes) {
    for (const label of scene.labels ?? []) {
      const key = label.toLowerCase();
      if (!tags.has(key)) tags.set(key, label);
    }
  }
  const selectedTag = tags.has(tagFilter) ? tagFilter : "";
  const needle = query.trim().toLowerCase();
  const searching = Boolean(needle || selectedTag);
  const folderTitles = new Map(folders.map((folder) => [folder.id, folder.title.toLowerCase()]));
  const rowsByFolder = new Map<string | null, PromptScene[]>();
  for (const scene of collection.scenes) {
    const folderId = scene.folderId ?? null;
    const labels = (scene.labels ?? []).map((label) => label.toLowerCase());
    if (selectedTag && !labels.includes(selectedTag)) continue;
    if (needle && !scene.title.toLowerCase().includes(needle)
      && !labels.some((label) => label.includes(needle))
      && !(folderId && folderTitles.get(folderId)?.includes(needle))) continue;
    const rows = rowsByFolder.get(folderId) ?? [];
    rows.push(scene);
    rowsByFolder.set(folderId, rows);
  }

  const setFolderOpen = (id: string, open: boolean) => {
    setClosed((previous) => {
      const next = new Set(previous);
      if (open) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const clearFilters = () => {
    setQuery("");
    setTagFilter("");
  };
  const filterByTag = (tag: string) => {
    setTagFilter(tag);
    if (tag) setClosed(new Set());
  };
  const openEditor = (next: Editor, triggerId: string) => {
    returnFocus.current = document.querySelector(`[data-scene-organizer="${CSS.escape(triggerId)}"]`);
    setEditor(next);
  };
  const restoreFocus = (event: Event) => {
    event.preventDefault();
    const target = returnFocus.current?.isConnected ? returnFocus.current : document.getElementById(`${sectionId}-search`);
    target?.focus();
  };
  const addScene = (folderId?: string) => {
    clearFilters();
    if (folderId) setFolderOpen(folderId, true);
    onAddScene(folderId);
  };
  const saveFolder = (title: string, existing?: SceneFolder) => {
    const saved = { id: existing?.id ?? createUuid(), title };
    onChange((current) => ({
      ...current,
      sceneFolders: existing
        ? (current.sceneFolders ?? []).map((folder) => folder.id === saved.id ? saved : folder)
        : [...(current.sceneFolders ?? []), saved],
    }));
    if (!existing) clearFilters();
    setEditor(null);
  };
  const dissolveFolder = (id: string) => {
    const updatedAt = nowIso();
    onChange((current) => ({
      ...current,
      sceneFolders: current.sceneFolders?.filter((folder) => folder.id !== id),
      scenes: current.scenes.map((scene) => scene.folderId === id
        ? { ...scene, folderId: undefined, updatedAt }
        : scene),
    }));
  };
  const organizeScene = (id: string, folderId: string | null, labels?: string[]) => {
    onChange((current) => updateSceneInCollection(current, id, (scene) => ({
      ...scene, folderId: folderId ?? undefined, labels: labels ?? scene.labels,
    })));
    if (folderId) setFolderOpen(folderId, true);
  };
  const editedScene = editor?.kind === "scene" ? collection.scenes.find((scene) => scene.id === editor.id) : undefined;

  const finishDrag = () => {
    setDragSceneId(null);
    setDropTarget(undefined);
  };
  const dropZone = (folderId: string | null) => {
    const canDrop = draggedScene && (draggedScene.folderId ?? null) !== folderId;
    return {
      className: cn(
        "rounded-lg",
        canDrop && "outline outline-1 -outline-offset-1 outline-dashed outline-[var(--geist-blue)]/45",
        canDrop && dropTarget === folderId && "bg-[var(--geist-blue-soft)] outline-solid outline-[var(--geist-blue)]",
      ),
      onDragOver: (event: DragEvent<HTMLDivElement>) => {
        if (!canDrop || !event.dataTransfer.types.includes(SCENE_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropTarget(folderId);
      },
      onDragLeave: (event: DragEvent<HTMLDivElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDropTarget((current) => current === folderId ? undefined : current);
        }
      },
      onDrop: (event: DragEvent<HTMLDivElement>) => {
        if (!canDrop || event.dataTransfer.getData(SCENE_DRAG_TYPE) !== draggedScene.id) return;
        event.preventDefault();
        organizeScene(draggedScene.id, folderId);
        const title = folders.find((folder) => folder.id === folderId)?.title ?? t("studio.unfiledScenes");
        setMoveAnnouncement(t("studio.sceneMovedToFolder", { name: draggedScene.title, folder: title }));
        finishDrag();
      },
    };
  };

  const renderScene = (scene: PromptScene) => {
    const active = collection.activeSceneId === scene.id;
    const menuId = `${sectionId}-scene-${scene.id}`;
    return (
      <li key={scene.id} className={cn(
        "rounded-lg border border-transparent py-0.5 pl-2 pr-0.5 text-xs",
        active
          ? "border-[var(--border-hairline)] bg-[var(--bg-surface)] font-medium text-[var(--fg-primary)]"
          : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
        dragSceneId === scene.id && "opacity-50",
      )}>
        <div className="flex min-w-0 items-center gap-1">
          <button type="button" aria-current={active || undefined} title={scene.title}
            onClick={() => onSelectScene(scene.id)}
            draggable={folders.length > 0}
            onDragStart={(event) => {
              event.dataTransfer.setData(SCENE_DRAG_TYPE, scene.id);
              event.dataTransfer.effectAllowed = "move";
              setDragSceneId(scene.id);
              setMoveAnnouncement("");
            }}
            onDragEnd={finishDrag}
            className={cn("min-w-0 flex-1 truncate py-1 text-left",
              folders.length ? "cursor-grab active:cursor-grabbing" : "cursor-pointer")}>
            {scene.title}
          </button>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button data-scene-organizer={menuId} size="icon-sm" variant="ghost" className="shrink-0"
                aria-label={t("studio.sceneMenu", { name: scene.title })}>
                <Ellipsis className="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => openEditor({ kind: "scene", id: scene.id }, menuId)}>
                <Tag className="h-3.5 w-3.5" />{t("studio.organizeScene")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => {
                clearFilters();
                onDuplicateScene(scene.id);
              }}>
                <Copy className="h-3.5 w-3.5" />{t("studio.duplicateScene")}
              </DropdownMenuItem>
              {collection.scenes.length > 1 ? (
                <DropdownMenuItem destructive onSelect={() => onDeleteScene(scene.id)}>
                  <Trash2 className="h-3.5 w-3.5" />{t("studio.deleteScene")}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {scene.labels?.length ? (
          <div className="flex flex-wrap gap-1 pb-1 pr-1">
            {scene.labels.map((label) => (
              <button key={label} type="button" title={label} aria-pressed={selectedTag === label.toLowerCase()}
                onClick={() => filterByTag(selectedTag === label.toLowerCase() ? "" : label.toLowerCase())}
                className="max-w-full cursor-pointer truncate rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--fg-secondary)] hover:text-[var(--geist-blue)] aria-pressed:bg-[var(--sidebar-active)] aria-pressed:text-[var(--geist-blue)]">
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </li>
    );
  };

  const unfiled = rowsByFolder.get(null) ?? [];
  return (
    <section aria-labelledby={sectionId} className="space-y-2 border-t border-[var(--border-hairline)] pt-3">
      <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 px-1">
        <h2 id={sectionId} className="min-w-0 flex-1 basis-0 truncate text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
          {t("studio.scenesPrefix")}{collection.scenes.length})
        </h2>
        <div className="flex shrink-0 items-center gap-0.5">
          <Button size="icon-sm" variant="ghost" title={t("studio.swapCollectionAction")}
            aria-label={t("studio.swapCollectionAction")} onClick={onOpenSwapCharacter}>
            <Users className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" title={t("studio.duplicateCollection")}
            aria-label={t("studio.duplicateCollection")} onClick={onDuplicateCollection}>
            <Copy className="h-3.5 w-3.5" />
          </Button>
          <Button data-scene-organizer={`${sectionId}-new`} size="icon-sm" variant="ghost" title={t("studio.newSceneFolder")}
            aria-label={t("studio.newSceneFolder")}
            onClick={() => openEditor({ kind: "folder" }, `${sectionId}-new`)}>
            <FolderPlus className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" title={t("studio.newScene")}
            aria-label={t("studio.newScene")} onClick={() => addScene()}>
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        <search className="contents" aria-label={t("studio.findScenes")}>
          {tags.size > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant={selectedTag ? "secondary" : "ghost"} className="shrink-0"
                  title={t("studio.filterSceneLabels")} aria-label={t("studio.filterSceneLabels")}>
                  <Tag className="h-3.5 w-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="max-h-64 max-w-[min(20rem,90vw)] overflow-y-auto">
                <DropdownMenuItem onSelect={() => setTagFilter("")}>{t("studio.allSceneLabels")}</DropdownMenuItem>
                {Array.from(tags).sort((a, b) => a[1].localeCompare(b[1])).map(([key, label]) => (
                  <DropdownMenuItem key={key} onSelect={() => filterByTag(key)}>
                    <span className="truncate">{label}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <CompactSearchInput id={`${sectionId}-search`} label={t("studio.findScenes")} value={query}
            onValueChange={(value) => {
              setQuery(value);
              if (value.trim()) setClosed(new Set());
            }} />
        </search>
      </div>
      {selectedTag ? (
        <Button size="sm" variant="secondary" onClick={() => setTagFilter("")}
          aria-label={t("studio.clearSceneLabelFilter", { name: tags.get(selectedTag) ?? "" })}
          className="max-w-full gap-1.5 px-1.5 text-[10px]">
          <span className="truncate">{tags.get(selectedTag)}</span>
          <X className="h-3 w-3 shrink-0" />
        </Button>
      ) : null}

      {folders.map((folder) => {
        const scenes = rowsByFolder.get(folder.id) ?? [];
        const menuId = `${sectionId}-folder-${folder.id}`;
        if (searching && !scenes.length && !draggedScene) return null;
        const zone = dropZone(folder.id);
        return (
          <div key={folder.id} {...zone}>
            <Disclosure
              title={<span className="flex min-w-0 items-center gap-1.5">
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--geist-blue)]" />
                <span className="truncate" title={folder.title}>{folder.title}</span>
              </span>}
              badge={<span className="text-[10px] tabular-mono opacity-65">{scenes.length}</span>}
              open={!closed.has(folder.id)}
              onOpenChange={(open) => setFolderOpen(folder.id, open)}
              className="rounded-lg border-0 bg-[var(--bg-elevated)]/45 pl-1.5 pr-0.5"
              contentClassName="ml-3 mr-1 border-l border-[var(--border-hairline)] pb-1.5 pl-1.5 pt-0"
              action={(
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button data-scene-organizer={menuId} size="icon-sm" variant="ghost"
                      aria-label={t("studio.sceneFolderMenu", { name: folder.title })}>
                      <Ellipsis className="h-3.5 w-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onSelect={() => addScene(folder.id)}>
                      <Plus className="h-3.5 w-3.5" />{t("studio.newScene")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openEditor({ kind: "folder", folder }, menuId)}>
                      <Pencil className="h-3.5 w-3.5" />{t("studio.renameSceneFolder")}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => dissolveFolder(folder.id)}>
                      <Trash2 className="h-3.5 w-3.5" />{t("studio.dissolveSceneFolder")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            >
              {scenes.length ? <ul className="space-y-0.5">{scenes.map(renderScene)}</ul> : (
                <p className="px-2 py-1 text-[11px] text-[var(--fg-muted)]">{t("studio.emptySceneFolder")}</p>
              )}
            </Disclosure>
          </div>
        );
      })}
      {unfiled.length || draggedScene?.folderId ? (
        <div {...dropZone(null)}>
          {folders.length ? <h3 className="px-2 py-1 text-[10px] text-[var(--fg-muted)]">{t("studio.unfiledScenes")}</h3> : null}
          {unfiled.length ? <ul className="space-y-0.5">{unfiled.map(renderScene)}</ul> : null}
        </div>
      ) : null}
      {searching && !rowsByFolder.size ? (
        <p role="status" className="px-2 py-2 text-xs text-[var(--fg-muted)]">{t("studio.noMatchingScenes")}</p>
      ) : null}
      <p role="status" className="sr-only">{moveAnnouncement}</p>

      <Dialog open={editor !== null} onOpenChange={(open) => { if (!open) setEditor(null); }}>
        {editor?.kind === "folder" ? (
          <FolderEditor key={editor.folder?.id ?? "new"} folder={editor.folder} folders={folders}
            onCloseAutoFocus={restoreFocus} onSave={(title) => saveFolder(title, editor.folder)} />
        ) : editedScene ? (
          <SceneEditor key={editedScene.id} scene={editedScene} folders={folders}
            onCloseAutoFocus={restoreFocus} onSave={(folderId, labels) => {
              organizeScene(editedScene.id, folderId, labels);
              setEditor(null);
            }} />
        ) : null}
      </Dialog>
    </section>
  );
}

function FolderEditor({ folder, folders, onCloseAutoFocus, onSave }: {
  folder?: SceneFolder;
  folders: SceneFolder[];
  onCloseAutoFocus: (event: Event) => void;
  onSave: (title: string) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [title, setTitle] = useState(folder?.title ?? "");
  const [duplicate, setDuplicate] = useState(false);
  return (
    <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus} className="space-y-3 bg-[var(--bg-surface)]">
      <DialogTitle>{t(folder ? "studio.renameSceneFolder" : "studio.newSceneFolder")}</DialogTitle>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        const cleanTitle = title.trim();
        if (!cleanTitle) return;
        if (folders.some((item) => item.id !== folder?.id && item.title.toLowerCase() === cleanTitle.toLowerCase())) {
          setDuplicate(true);
          return;
        }
        onSave(cleanTitle);
      }}>
        <div className="space-y-1">
          <label htmlFor={id} className="text-xs text-[var(--fg-secondary)]">{t("studio.sceneFolderName")}</label>
          <Input id={id} name="title" required value={title} aria-invalid={duplicate}
            aria-describedby={duplicate ? `${id}-error` : undefined}
            onChange={(event) => {
              setTitle(event.target.value);
              setDuplicate(false);
            }} />
          {duplicate ? (
            <p id={`${id}-error`} role="alert" className="text-xs text-[var(--geist-red)]">{t("studio.sceneFolderNameExists")}</p>
          ) : null}
        </div>
        <EditorActions />
      </form>
    </DialogContent>
  );
}

function SceneEditor({ scene, folders, onCloseAutoFocus, onSave }: {
  scene: PromptScene;
  folders: SceneFolder[];
  onCloseAutoFocus: (event: Event) => void;
  onSave: (folderId: string | null, labels: string[]) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [folderId, setFolderId] = useState(scene.folderId ?? UNFILED);
  const [labels, setLabels] = useState(scene.labels ?? []);
  const [draft, setDraft] = useState("");
  const nextLabels = () => {
    const value = draft.trim();
    return value && !labels.some((label) => label.toLowerCase() === value.toLowerCase()) ? [...labels, value] : labels;
  };
  const addLabel = () => {
    setLabels(nextLabels());
    setDraft("");
  };
  return (
    <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus} className="space-y-3 bg-[var(--bg-surface)]">
      <DialogTitle>{t("studio.organizeScene")}</DialogTitle>
      <p className="truncate text-xs text-[var(--fg-secondary)]" title={scene.title}>{scene.title}</p>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        onSave(folderId === UNFILED ? null : folderId, nextLabels());
      }}>
        {folders.length ? (
          <div className="space-y-1">
            <label htmlFor={`${id}-folder`} className="text-xs text-[var(--fg-secondary)]">{t("studio.sceneFolder")}</label>
            <Select value={folderId} onValueChange={setFolderId} name="folder">
              <SelectTrigger id={`${id}-folder`}><SelectValue /></SelectTrigger>
              <SelectContent className="z-[60]">
                <SelectItem value={UNFILED}>{t("studio.unfiledScenes")}</SelectItem>
                {folders.map((folder) => <SelectItem key={folder.id} value={folder.id}>{folder.title}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        <div className="space-y-1.5">
          <label htmlFor={`${id}-tag`} className="text-xs text-[var(--fg-secondary)]">{t("studio.sceneLabels")}</label>
          {labels.length ? (
            <ul className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
              {labels.map((label) => (
                <li key={label} className="flex max-w-full items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-xs">
                  <span className="truncate" title={label}>{label}</span>
                  <button type="button" aria-label={t("studio.removeSceneLabel", { name: label })}
                    onClick={() => setLabels((items) => items.filter((item) => item !== label))}
                    className="shrink-0 cursor-pointer rounded p-0.5 text-[var(--fg-muted)] hover:text-[var(--fg-primary)]">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="flex items-center gap-2">
            <Input id={`${id}-tag`} name="tag" value={draft} placeholder={t("studio.addSceneLabel")}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && draft.trim() && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  addLabel();
                }
              }} />
            <Button type="button" variant="secondary" onClick={addLabel} disabled={!draft.trim()}>
              <Plus className="h-3.5 w-3.5" />{t("common.add")}
            </Button>
          </div>
        </div>
        <EditorActions />
      </form>
    </DialogContent>
  );
}

function EditorActions() {
  const { t } = useI18n();
  return (
    <div className="flex justify-end gap-2">
      <DialogClose asChild><Button type="button" variant="secondary">{t("common.cancel")}</Button></DialogClose>
      <Button type="submit">{t("studio.apply")}</Button>
    </div>
  );
}
