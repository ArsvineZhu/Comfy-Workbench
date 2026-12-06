import { useState, type ReactNode } from "react";
import { Archive, BookOpen, Copy, FolderPlus, Layers, Plus, Settings2, Trash2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { SearchInput } from "@/components/ui/search-input";
import { cn, shortModelName } from "@/lib/utils";
import type { CollectionSummary, PromptCollection } from "@/studio/contracts/document";
import { useI18n } from "@/i18n";

interface CollectionRailProps {
  collections: CollectionSummary[];
  activeCollection: PromptCollection | null;
  collectionSettings: ReactNode;
  saving: boolean;
  dirty: boolean;
  onSelectCollection: (id: string) => void;
  onCreateCollection: () => void;
  onDuplicateCollection: () => void;
  onOpenSwapCharacter: () => void;
  onDeleteCollection: (id: string) => void;
  onSelectScene: (sceneId: string) => void;
  onAddScene: () => void;
  onDuplicateScene: (sceneId: string) => void;
  onDeleteScene: (sceneId: string) => void;
  onOpenPresets: () => void;
  onOpenBundle: () => void;
}

export function CollectionRail({
  collections,
  activeCollection,
  collectionSettings,
  saving,
  dirty,
  onSelectCollection,
  onCreateCollection,
  onDuplicateCollection,
  onOpenSwapCharacter,
  onDeleteCollection,
  onSelectScene,
  onAddScene,
  onDuplicateScene,
  onDeleteScene,
  onOpenPresets,
  onOpenBundle,
}: CollectionRailProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const filteredCollections = collections.filter(
    (c) =>
      !needle ||
      c.title.toLowerCase().includes(needle) ||
      (c.workflowName ?? "").toLowerCase().includes(needle) ||
      (c.characterLora ?? "").toLowerCase().includes(needle),
  );

  return (
    <div className="flex h-full flex-col bg-[var(--bg-sidebar)] backdrop-blur-md">
      <div className="p-2.5 space-y-2 border-b border-[var(--border-hairline)]">
        <div className="flex items-center justify-between gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
            {t("studio.collectionsScenes")}
          </span>
          <span className="text-[10px] tabular-mono text-[var(--fg-quaternary)]">
            {saving ? t("studio.saving") : dirty ? t("studio.waitingToSync") : t("studio.saved")}
          </span>
        </div>
        <SearchInput value={query} onValueChange={setQuery} placeholder={t("studio.filterCollections")} />
        <div className="flex items-center gap-1">
          <Button size="sm" variant="secondary" className="flex-1" onClick={onCreateCollection}>
            <FolderPlus className="h-3.5 w-3.5" />
            {t("studio.newCollection")}
          </Button>
          <Button size="icon-sm" variant="ghost" title={t("studio.basePreset")} onClick={onOpenPresets}>
            <BookOpen className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="ghost" title={t("studio.importExport")} onClick={onOpenBundle}>
            <Archive className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-4">
        <div className="space-y-0.5">
          {filteredCollections.map((col) => {
            const active = activeCollection?.id === col.id;
            return (
              <div
                key={col.id}
                className={cn(
                  "group flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors",
                  active
                    ? "bg-[var(--sidebar-active)] text-[var(--geist-blue)] font-medium"
                    : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
                )}
              >
                <button
                  type="button"
                  onClick={() => onSelectCollection(col.id)}
                  className="flex min-w-0 flex-1 items-start gap-1.5 text-left cursor-pointer"
                >
                  <Layers className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{col.title}</span>
                    {col.characterLora && col.characterLora !== "None" ? (
                      <span
                        className="block truncate font-mono text-[10px] font-normal text-[var(--fg-muted)]"
                        title={col.characterLora}
                      >
                        {shortModelName(col.characterLora)}
                      </span>
                    ) : null}
                  </span>
                </button>
                <span className="text-[10px] tabular-mono opacity-65 shrink-0">{col.sceneCount}</span>
                {active ? (
                  <Dialog>
                    <DialogTrigger asChild>
                      <Button size="icon-sm" variant="ghost" title={t("studio.collectionSettings")} aria-label={t("studio.collectionSettings")}>
                        <Settings2 className="h-3.5 w-3.5" />
                      </Button>
                    </DialogTrigger>
                    <DialogContent aria-describedby={undefined}
                      className="flex max-h-[86dvh] w-[min(94vw,50rem)] max-w-none flex-col gap-4 overflow-hidden bg-[var(--bg-surface)]">
                      <DialogTitle>{t("studio.collectionSettings")}</DialogTitle>
                      <div className="min-h-0 overflow-y-auto overscroll-contain">{collectionSettings}</div>
                    </DialogContent>
                  </Dialog>
                ) : null}
                {active && collections.length > 1 ? (
                  <button
                    type="button"
                    aria-label={t("studio.deleteCollection")}
                    onClick={() => onDeleteCollection(col.id)}
                    className="opacity-0 group-hover:opacity-100 text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>

        {activeCollection ? (
          <div className="border-t border-[var(--border-hairline)] pt-3 space-y-1.5">
            <div className="flex items-center justify-between px-1">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
                {t("studio.scenesPrefix")}{activeCollection.scenes.length})
              </span>
              <div className="flex items-center gap-0.5">
                <Button size="icon-sm" variant="ghost" title={t("studio.swapCollectionAction")} onClick={onOpenSwapCharacter}>
                  <Users className="h-3 w-3" />
                </Button>
                <Button size="icon-sm" variant="ghost" title={t("studio.duplicateCollection")} onClick={onDuplicateCollection}>
                  <Copy className="h-3 w-3" />
                </Button>
                <Button size="icon-sm" variant="ghost" title={t("studio.newScene")} onClick={onAddScene}>
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div className="space-y-0.5">
              {activeCollection.scenes.map((scene) => {
                const active = activeCollection.activeSceneId === scene.id;
                return (
                  <div
                    key={scene.id}
                    className={cn(
                      "group flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors",
                      active
                        ? "bg-[var(--bg-surface)] text-[var(--fg-primary)] font-medium shadow-[var(--shadow-card)] border border-[var(--border-hairline)]"
                        : "text-[var(--fg-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--fg-primary)]",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectScene(scene.id)}
                      className="min-w-0 flex-1 truncate text-left cursor-pointer"
                    >
                      {scene.title}
                    </button>
                    <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 shrink-0">
                      <button
                        type="button"
                        aria-label={t("studio.duplicateScene")}
                        onClick={() => onDuplicateScene(scene.id)}
                        className="p-0.5 text-[var(--fg-muted)] hover:text-[var(--fg-primary)] cursor-pointer"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                      {activeCollection.scenes.length > 1 ? (
                        <button
                          type="button"
                          aria-label={t("studio.deleteScene")}
                          onClick={() => onDeleteScene(scene.id)}
                          className="p-0.5 text-[var(--fg-muted)] hover:text-[var(--geist-red)] cursor-pointer"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
