import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Copy,
  Eye,
  FolderSync,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  RefreshCw,
  Send,
  Trash2,
} from "lucide-react";
import type { AssetSummary, StudioMediaItem } from "@comfy-workbench/protocol";
import { callOp, mediaUrl } from "../../../infra/ipc";
import {
  Badge,
  Button,
  Disclosure,
  SafeImage,
  SearchInput,
  SegmentedControl,
  blobToBase64,
  cn,
  copyToClipboard,
  formatBytes,
} from "../../../ui";
import {
  extractPromptsFromMetadata,
  formatWorkbenchErrorMessage,
  useStudioText,
} from "../model/studioText";

type GalleryScope = "output" | "input" | "assets";
type AssetSafetyProp = AssetSummary["safety"];

interface UnifiedGalleryEntry {
  readonly id: string;
  readonly scope: GalleryScope;
  readonly name: string;
  readonly relPath?: string;
  readonly folder?: "output" | "input";
  readonly sha256?: string;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly safety?: AssetSafetyProp;
  readonly promptMeta?: Record<string, unknown>;
}

function fromStudioMedia(item: StudioMediaItem, folder: "output" | "input"): UnifiedGalleryEntry {
  return {
    id: `${folder}:${item.relPath}`,
    scope: folder,
    name: item.name,
    relPath: item.relPath,
    folder,
    ...(item.sha256 ? { sha256: item.sha256 } : {}),
    width: item.width,
    height: item.height,
    sizeBytes: item.sizeBytes,
    ...(item.promptMeta ? { promptMeta: item.promptMeta } : {}),
  };
}

function fromArchivedAsset(asset: AssetSummary): UnifiedGalleryEntry {
  const bytes = "sizeBytes" in asset && typeof asset.sizeBytes === "number" ? asset.sizeBytes : 0;
  return {
    id: `asset:${asset.sha256}`,
    scope: "assets",
    name: `${asset.sha256.slice(0, 14)}.png`,
    sha256: asset.sha256,
    width: asset.width,
    height: asset.height,
    sizeBytes: bytes,
    safety: asset.safety,
  };
}

async function fetchGalleryEntries(scope: GalleryScope): Promise<readonly UnifiedGalleryEntry[]> {
  if (scope === "assets") {
    const res = await callOp("assets.list", { limit: 96 });
    const items = Array.isArray(res?.items) ? res.items : [];
    return items.map(fromArchivedAsset);
  }
  const res = await callOp("assets.studioMedia.list", { folder: scope });
  const items = Array.isArray(res?.items) ? res.items : [];
  return items.map((item) => fromStudioMedia(item, scope));
}

export interface NativeGalleryViewProps {
  readonly onSendToVision: (sha256: string) => void;
  readonly onSendPromptToScene: (positive: string, negative: string) => void;
  readonly onUseAsWorkflowInput: (filename: string, sha256: string) => void;
  readonly onNotify: (message: string, tone?: "default" | "error") => void;
}

export function NativeGalleryView({
  onSendToVision,
  onSendPromptToScene,
  onUseAsWorkflowInput,
  onNotify,
}: NativeGalleryViewProps): React.JSX.Element {
  const { t } = useStudioText();
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const [scope, setScope] = useState<GalleryScope>("output");
  const [query, setQuery] = useState("");
  const [galleryState, setGalleryState] = useState<{
    readonly loading: boolean;
    readonly ingesting: boolean;
    readonly entries: readonly UnifiedGalleryEntry[];
  }>({
    loading: true,
    ingesting: false,
    entries: [],
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [resolvedMetaById, setResolvedMetaById] = useState<
    Readonly<Record<string, Record<string, unknown>>>
  >({});

  const loadScope = useCallback(async (targetScope: GalleryScope) => {
    setGalleryState((prev) => ({ ...prev, loading: true }));
    try {
      const entries = await fetchGalleryEntries(targetScope);
      setGalleryState((prev) => ({ ...prev, loading: false, entries }));
    } catch (err) {
      setGalleryState((prev) => ({ ...prev, loading: false, entries: [] }));
      onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchGalleryEntries(scope)
      .then((entries) => {
        if (!cancelled) {
          setGalleryState((prev) => ({ ...prev, loading: false, entries }));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setGalleryState((prev) => ({ ...prev, loading: false, entries: [] }));
          onNotifyRef.current(formatWorkbenchErrorMessage(err), "error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [scope]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return galleryState.entries;
    return galleryState.entries.filter(
      (entry) =>
        entry.name.toLowerCase().includes(q) ||
        (entry.relPath ?? "").toLowerCase().includes(q) ||
        (entry.sha256 ?? "").toLowerCase().includes(q),
    );
  }, [galleryState.entries, query]);

  const selectedEntry = useMemo(
    () =>
      filteredEntries.find((item) => item.id === selectedId) ??
      galleryState.entries.find((item) => item.id === selectedId) ??
      null,
    [filteredEntries, galleryState.entries, selectedId],
  );

  const selectedHasCachedMeta = Boolean(
    selectedEntry && (selectedEntry.promptMeta || resolvedMetaById[selectedEntry.id] !== undefined),
  );

  useEffect(() => {
    if (!selectedEntry || selectedHasCachedMeta) return;
    let cancelled = false;
    const entryId = selectedEntry.id;
    const loadDetail = async (): Promise<Record<string, unknown>> => {
      if (selectedEntry.scope === "assets" && selectedEntry.sha256) {
        const detail = await callOp("assets.get", { sha256: selectedEntry.sha256 });
        return detail?.promptMeta ?? {};
      }
      if (selectedEntry.folder && selectedEntry.relPath) {
        const item = await callOp("assets.studioMedia.metadata", {
          folder: selectedEntry.folder,
          relPath: selectedEntry.relPath,
        });
        return item?.promptMeta ?? {};
      }
      return {};
    };
    void loadDetail()
      .then((meta) => {
        if (!cancelled) {
          setResolvedMetaById((prev) => ({ ...prev, [entryId]: meta }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedMetaById((prev) => ({ ...prev, [entryId]: {} }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedEntry, selectedHasCachedMeta]);

  const handleIngestFolder = async () => {
    if (scope === "assets") {
      await loadScope("assets");
      return;
    }
    setGalleryState((prev) => ({ ...prev, ingesting: true }));
    try {
      const res = await callOp("assets.syncStudioMedia", { folder: scope, ingest: true });
      const items = Array.isArray(res?.items) ? res.items : [];
      const mapped = items.map((item) => fromStudioMedia(item, scope));
      setGalleryState({ loading: false, ingesting: false, entries: mapped });
      onNotify(t("studio.ingestFolderDone", { count: mapped.length }));
    } catch (err) {
      setGalleryState((prev) => ({ ...prev, ingesting: false }));
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const ensureEntrySha = async (entry: UnifiedGalleryEntry): Promise<string | null> => {
    if (entry.sha256) return entry.sha256;
    if (!entry.folder) return null;
    try {
      const res = await callOp("assets.syncStudioMedia", { folder: entry.folder, ingest: true });
      const items = Array.isArray(res?.items) ? res.items : [];
      const mapped = items.map((item) => fromStudioMedia(item, entry.folder!));
      setGalleryState((prev) => ({ ...prev, entries: mapped }));
      const matched = mapped.find((m) => m.relPath === entry.relPath);
      return matched?.sha256 ?? null;
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
      return null;
    }
  };

  const handleStageAsInput = async (entry: UnifiedGalleryEntry) => {
    const sha = await ensureEntrySha(entry);
    if (!sha) return;
    onUseAsWorkflowInput(entry.name, sha);
    onNotify(t("studio.stagedInput", { name: entry.name }));
  };

  const handleSendToVision = async (entry: UnifiedGalleryEntry) => {
    const sha = await ensureEntrySha(entry);
    if (!sha) return;
    onSendToVision(sha);
  };

  const handleUploadImage = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify(t("studio.supportedImageFiles"), "error");
      return;
    }
    try {
      const dataB64 = await blobToBase64(file);
      const uploaded = await callOp("assets.upload", {
        dataB64,
        sourceName: file.name,
        originKind: "studioInput",
      });
      const sha = uploaded?.summary?.sha256;
      setScope("assets");
      await loadScope("assets");
      if (sha) {
        setSelectedId(`asset:${sha}`);
      }
      onNotify(t("studio.imageUploaded", { name: file.name }));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const handleDeleteAsset = async (entry: UnifiedGalleryEntry) => {
    if (!entry.sha256) return;
    try {
      await callOp("assets.delete", { sha256: entry.sha256, deleteBlob: false });
      setSelectedId((cur) => (cur === entry.id ? null : cur));
      await loadScope(scope);
      onNotify(t("studio.imageDeleted"));
    } catch (err) {
      onNotify(formatWorkbenchErrorMessage(err), "error");
    }
  };

  const activeMeta = selectedEntry
    ? (selectedEntry.promptMeta ?? resolvedMetaById[selectedEntry.id])
    : undefined;
  const extractedPrompts = useMemo(() => extractPromptsFromMetadata(activeMeta), [activeMeta]);

  return (
    <div className="studio-gallery-view" data-testid="studio-gallery-view">
      <div className="studio-gallery-view__toolbar">
        <SegmentedControl
          size="sm"
          value={scope}
          onValueChange={(next) => {
            setGalleryState((prev) => ({ ...prev, loading: true }));
            setScope(next);
            setSelectedId(null);
          }}
          options={[
            { value: "output", label: t("studio.sourceOutput") },
            { value: "input", label: t("studio.sourceInput") },
            { value: "assets", label: t("studio.archivedSource") },
          ]}
          aria-label={t("studio.gallery")}
        />
        <div className="studio-gallery-view__toolbar-right">
          <div className="studio-gallery-view__search">
            <SearchInput
              value={query}
              onValueChange={setQuery}
              placeholder={t("studio.searchImagePaths")}
            />
          </div>
          {scope !== "assets" ? (
            <Button
              size="sm"
              variant="outline"
              disabled={galleryState.ingesting}
              onClick={() => void handleIngestFolder()}
            >
              <FolderSync className={cn("h-3.5 w-3.5", galleryState.ingesting && "animate-spin")} />
              <span>
                {galleryState.ingesting ? t("studio.ingestingFolder") : t("studio.ingestFolder")}
              </span>
            </Button>
          ) : null}
          <label className="studio-gallery-upload-label">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>{t("studio.upload")}</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleUploadImage(file);
                e.target.value = "";
              }}
            />
          </label>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={galleryState.loading}
            aria-label={t("common.refresh")}
            title={t("common.refresh")}
            onClick={() => void loadScope(scope)}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", galleryState.loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      <div className="studio-gallery-view__meta-strip">
        <span>
          {t("studio.galleryTotal")} {filteredEntries.length} {t("studio.images")}
        </span>
        <Badge variant="outline">
          {scope === "assets" ? t("studio.archivedSource") : t("studio.localComfySource")}
        </Badge>
      </div>

      <div className="studio-gallery-view__split">
        <div className="studio-gallery-view__grid-pane">
          {galleryState.loading && filteredEntries.length === 0 ? (
            <div className="studio-loading-screen">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("studio.loadingGallery")}</span>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="studio-fallback-empty">{t("studio.noGalleryImages")}</div>
          ) : (
            <div className="studio-gallery-grid">
              {filteredEntries.map((entry) => {
                const active = selectedEntry?.id === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedId(entry.id)}
                    className={cn("studio-gallery-tile", active && "studio-gallery-tile--active")}
                  >
                    {entry.sha256 ? (
                      <SafeImage
                        src={mediaUrl("thumb", entry.sha256)}
                        alt={entry.name}
                        safety={entry.safety}
                        allowReveal={false}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="studio-gallery-tile__unindexed">
                        <ImageIcon className="h-6 w-6 opacity-45" />
                      </div>
                    )}
                    <span className="studio-gallery-tile__badge">
                      {entry.sha256 ? t("studio.archivedSource") : t("studio.localSource")}
                    </span>
                    <div className="studio-gallery-tile__caption">{entry.name}</div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <aside className="studio-gallery-inspector">
          {selectedEntry ? (
            <>
              <div className="studio-gallery-inspector__preview">
                {selectedEntry.sha256 ? (
                  <SafeImage
                    src={mediaUrl("blob", selectedEntry.sha256)}
                    alt={selectedEntry.name}
                    safety={selectedEntry.safety}
                    allowReveal
                    className="max-h-56 w-auto rounded-lg object-contain"
                  />
                ) : (
                  <div className="studio-gallery-tile__unindexed py-10">
                    <ImageIcon className="h-8 w-8 opacity-45" />
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="break-all text-xs font-semibold">{selectedEntry.name}</div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">
                    {selectedEntry.scope === "assets"
                      ? t("studio.archivedSource")
                      : t("studio.localComfySource")}
                  </Badge>
                  {selectedEntry.width > 0 && selectedEntry.height > 0 ? (
                    <Badge variant="outline" className="font-mono">
                      {selectedEntry.width}×{selectedEntry.height}
                    </Badge>
                  ) : null}
                  {selectedEntry.sizeBytes > 0 ? (
                    <Badge variant="outline" className="font-mono">
                      {formatBytes(selectedEntry.sizeBytes)}
                    </Badge>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="primary"
                  shape="pill"
                  onClick={() => void handleStageAsInput(selectedEntry)}
                >
                  <ArrowRight className="h-3.5 w-3.5" />
                  <span>{t("studio.setInput")}</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void handleSendToVision(selectedEntry)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span>{t("studio.sendToVision")}</span>
                </Button>
                {extractedPrompts.positive || extractedPrompts.negative ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      onSendPromptToScene(extractedPrompts.positive, extractedPrompts.negative)
                    }
                  >
                    <Send className="h-3.5 w-3.5" />
                    <span>{t("studio.extractPrompts")}</span>
                  </Button>
                ) : null}
                {selectedEntry.scope === "assets" && selectedEntry.sha256 ? (
                  <Button
                    size="sm"
                    variant="destructive"
                    aria-label={t("common.delete")}
                    onClick={() => void handleDeleteAsset(selectedEntry)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                ) : null}
              </div>

              {extractedPrompts.parameters.length > 0 ? (
                <Disclosure
                  defaultOpen
                  title={t("run.params.pngMetadata")}
                  badge={
                    <span className="font-mono text-[10px]">
                      {t("run.params.itemCount", { count: extractedPrompts.parameters.length })}
                    </span>
                  }
                >
                  <dl className="studio-gallery-meta-dl">
                    {extractedPrompts.parameters.map(([key, val]) => (
                      <div key={key} className="studio-gallery-meta-dl__row">
                        <dt className="truncate">{key}</dt>
                        <dd className="flex items-center gap-1 truncate font-mono">
                          <span className="truncate" title={val}>
                            {val}
                          </span>
                          <button
                            type="button"
                            aria-label={t("run.params.copyFieldAria", { field: key })}
                            onClick={() => {
                              void copyToClipboard(val);
                              onNotify(t("studio.copiedValue", { value: val }));
                            }}
                            className="studio-icon-btn studio-icon-btn--tiny"
                          >
                            <Copy className="h-2.5 w-2.5" />
                          </button>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </Disclosure>
              ) : null}

              {extractedPrompts.positive ? (
                <div className="space-y-1">
                  <div className="studio-compiled-drawer__label">{t("studio.positivePrompt")}</div>
                  <pre className="studio-compiled-drawer__pre">{extractedPrompts.positive}</pre>
                </div>
              ) : null}

              {extractedPrompts.negative ? (
                <div className="space-y-1">
                  <div className="studio-compiled-drawer__label">{t("studio.negativePrompt")}</div>
                  <pre className="studio-compiled-drawer__pre studio-compiled-drawer__pre--muted">
                    {extractedPrompts.negative}
                  </pre>
                </div>
              ) : null}
            </>
          ) : (
            <div className="studio-empty-hint py-8 text-center">
              {t("studio.gallerySelectHint")}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
