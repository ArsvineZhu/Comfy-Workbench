import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CloudDownload, Eye, ImagePlus, RefreshCw, RotateCcw, Send, Trash2 } from "lucide-react";
import type { ControlValue } from "@/api/history";
import type { VisionSource } from "@/api/vision";
import { formatErrorNotice, resolveBackendUrl } from "@/api/http";
import { RunParamsCard } from "@/components/RunParamsCard";
import { SafeImage } from "@/components/SafeImage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { InfoTip } from "@/components/ui/tooltip";
import { nsfwCheckForStudioMedia } from "@/lib/nsfw";
import { copyText } from "@/lib/platform";
import { cn, formatBytes } from "@/lib/utils";
import { studioApi } from "@/studio/api";
import type { GalleryItem } from "@/studio/contracts/media";
import { galleryVisionSource, stageGalleryItem } from "@/studio/lib/media";
import { GALLERY_PAGE_SIZE, studioQueries } from "@/studio/queries";
import { invalidateStudioMedia } from "@/studio/queryKeys";
import { type MessageKey, useI18n } from "@/i18n";

interface NativeGalleryViewProps {
  activeInstanceUrl?: string;
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sendingToVision: boolean;
  onSendPromptToScene: (positive: string, negative: string) => void;
  onRestoreRunParams?: (payload: {
    title: string;
    positive: string;
    negative: string;
    workflowName?: string | null;
    overrides?: Record<string, ControlValue>;
    inputAssets?: Record<string, string>;
    seedUsed?: number;
    batchSize?: number;
    collectionId?: string | null;
    sceneId?: string | null;
  }) => void;
  onUseAsWorkflowInput: (widgetValue: string, sha256?: string | null) => void;
  onNotify: (msg: string, tone?: "default" | "error", detail?: string) => void;
}

const SOURCE_BADGE: Record<NonNullable<GalleryItem["source"]>, MessageKey> = {
  local: "studio.localSource",
  remote: "prompts.instanceCloud",
  archived: "studio.archivedSource",
};

export function NativeGalleryView({
  activeInstanceUrl = "",
  onSendToVision,
  sendingToVision,
  onSendPromptToScene,
  onRestoreRunParams,
  onUseAsWorkflowInput,
  onNotify,
}: NativeGalleryViewProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [scope, setScope] = useState<"output" | "input">("output");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [selection, setSelection] = useState<{ item: GalleryItem; instanceUrl: string } | null>(null);
  const selected = selection && (selection.item.source !== "remote" || selection.instanceUrl === activeInstanceUrl)
    ? selection.item : null;
  const options = studioQueries.gallery(scope, debouncedQuery, scope === "output" ? activeInstanceUrl : "");
  const gallery = useInfiniteQuery(options);
  const metadataQuery = useQuery(studioQueries.metadata(selected, activeInstanceUrl));
  const metadata = metadataQuery.data;
  const pages = gallery.data?.pages;
  const items = useMemo(() => pages?.flatMap((page) => page.items) ?? [], [pages]);
  const newestPage = pages?.at(-1);
  const loading = gallery.isFetching;

  const reloadGallery = async () => {
    await queryClient.fetchQuery({
      queryKey: options.queryKey,
      queryFn: async ({ signal }) => ({
        pages: [await studioApi.listGalleryImages(scope, debouncedQuery, 0, GALLERY_PAGE_SIZE, { signal, refresh: true })],
        pageParams: [0],
      }),
      staleTime: 0,
    }).catch(() => undefined); // The gallery query presents failures for both automatic and manual reads.
  };

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 120);
    return () => window.clearTimeout(timer);
  }, [query]);

  const queryError = gallery.error ?? (selected?.source !== "archived" ? metadataQuery.error : null);
  useEffect(() => {
    if (queryError) {
      const notice = formatErrorNotice(queryError);
      onNotify(notice.message, "error", notice.detail);
    }
  }, [onNotify, queryError]);

  const handleStage = async (item: GalleryItem) => {
    try {
      const staged = await stageGalleryItem(item);
      void invalidateStudioMedia(queryClient, "input");
      onUseAsWorkflowInput(staged.widgetValue, staged.sha256 ?? item.localSha256 ?? null);
      onNotify(t("studio.stagedInput", { name: staged.filename }));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    }
  };

  const handleDelete = async (item: GalleryItem) => {
    try {
      await studioApi.deleteGalleryImage(item.scope, item.relativePath);
      setSelection((current) => current?.item.id === item.id ? null : current);
      void invalidateStudioMedia(queryClient, item.scope);
      onNotify(t("studio.imageDeleted"));
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    }
  };

  const handleSyncRemote = async () => {
    setSyncing(true);
    try {
      const res = await studioApi.syncGalleryOutputs();
      onNotify(t("studio.cloudSyncDone", { added: res.syncedCount, skipped: res.skippedCount }));
      void invalidateStudioMedia(queryClient, "output");
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    } finally {
      setSyncing(false);
    }
  };

  const nsfwCheckFor = (item: GalleryItem) =>
    nsfwCheckForStudioMedia(item.scope, item.relativePath, item.localSha256, item.remote);

  return (
    <div className="flex h-full flex-col min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5 shrink-0">
        <SegmentedControl
          size="sm"
          value={scope}
          onValueChange={(next) => {
            setScope(next);
            setSelection(null);
          }}
          options={[
            { value: "output", label: t("studio.sourceOutput") },
            { value: "input", label: t("studio.sourceInput") },
          ]}
        />
        <div className="flex items-center gap-2 flex-1 max-w-md justify-end">
          <SearchInput value={query} onValueChange={setQuery} placeholder={t("studio.searchImagePaths")} />
          {scope === "output" && newestPage?.sourceInfo?.activeInstance?.online ? (
            <Button
              size="sm"
              variant="outline"
              disabled={syncing}
              onClick={() => void handleSyncRemote()}
              title={t("studio.cloudSyncHelp")}
            >
              <CloudDownload className={cn("h-3.5 w-3.5", syncing && "animate-pulse")} />
              <span>{syncing ? t("studio.syncing") : t("studio.syncCloud")}</span>
            </Button>
          ) : null}
          <label className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-xs hover:border-[var(--border-strong)] cursor-pointer">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>{t("studio.upload")}</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  void studioApi
                    .uploadInputImage(file)
                    .then(() => {
                      setScope("input");
                      setSelection(null);
                      void invalidateStudioMedia(queryClient, "input");
                      onNotify(t("studio.imageUploaded", { name: file.name }));
                    })
                    .catch((err) => {
                      const notice = formatErrorNotice(err);
                      onNotify(notice.message, "error", notice.detail);
                    });
                }
                e.target.value = "";
              }}
            />
          </label>
          <Button size="icon-sm" variant="ghost" onClick={() => void reloadGallery()} disabled={loading} aria-label={t("common.refresh")}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {newestPage?.sourceInfo ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 px-4 py-1.5 text-[11px] text-[var(--fg-muted)] shrink-0">
          <span>{t("studio.galleryTotal")} {newestPage.total} {t("studio.images")}</span>
          <Badge>{t("studio.localSource")} {newestPage.sourceInfo.localCount}</Badge>
          {scope === "output" && newestPage.sourceInfo.archivedCount > 0 ? (
            <Badge variant="blue">{t("studio.archivedSource")} {newestPage.sourceInfo.archivedCount}</Badge>
          ) : null}
          {scope === "output" && newestPage.sourceInfo.remoteCount > 0 ? (
            <Badge variant="green">{t("studio.cloudOnline")} {newestPage.sourceInfo.remoteCount}</Badge>
          ) : null}
          <InfoTip
            text={t("studio.gallerySourceDetails", { path: newestPage.sourceInfo.localDir ?? t("studio.notSet") })}
          />
        </div>
      ) : null}

      <div className="flex flex-1 min-h-0 flex-col md:flex-row overflow-hidden">
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {items.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--fg-muted)]">
              {loading ? t("studio.loadingGallery") : t("studio.noGalleryImages")}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {items.map((item) => {
                const check = nsfwCheckFor(item);
                const srcTag = item.source ? t(SOURCE_BADGE[item.source]) : null;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelection({ item, instanceUrl: activeInstanceUrl })}
                    className={cn(
                      "group relative aspect-square overflow-hidden rounded-xl border bg-[var(--bg-stage)] text-left transition-all cursor-pointer",
                      selected?.id === item.id
                        ? "border-[var(--geist-blue)] ring-2 ring-[var(--geist-blue)]/40"
                        : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]",
                    )}
                  >
                    <SafeImage
                      src={resolveBackendUrl(item.thumbUrl)}
                      alt={item.filename}
                      nsfwKey={check.id}
                      check={check}
                      knownVerdict={item.nsfw ?? null}
                      loading="lazy"
                      className="h-full w-full object-cover"
                    />
                    {srcTag && item.source !== "local" ? (
                      <span className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[9px] text-white/90 backdrop-blur-xs">
                        {srcTag}
                      </span>
                    ) : null}
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-black/70 px-2 py-1 text-[10px] text-white truncate backdrop-blur-xs">
                      {item.filename}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {gallery.hasNextPage ? (
            <div className="flex justify-center pt-1">
              <Button size="sm" variant="outline" disabled={loading} onClick={() => void gallery.fetchNextPage()}>
                {loading ? t("studio.loading") : t("studio.loadMore")}
              </Button>
            </div>
          ) : null}
        </div>

        {selected ? (
          <div className="w-full md:w-80 border-t md:border-t-0 md:border-l border-[var(--border-hairline)] bg-[var(--bg-surface)] overflow-y-auto p-4 space-y-3 shrink-0">
            <div className="surface-stage overflow-hidden rounded-xl border border-[var(--border-hairline)] p-2 flex justify-center">
              <SafeImage
                src={resolveBackendUrl(selected.imageUrl)}
                alt={selected.filename}
                nsfwKey={nsfwCheckFor(selected).id}
                check={nsfwCheckFor(selected)}
                knownVerdict={selected.nsfw ?? null}
                allowReveal
                wrapperClassName="max-h-56 w-full flex justify-center rounded overflow-hidden"
                className="max-h-56 object-contain rounded"
              />
            </div>

            <div className="space-y-1">
              <div className="text-xs font-semibold text-[var(--fg-primary)] break-all">{selected.filename}</div>
              <div className="flex flex-wrap gap-1.5 text-[11px] tabular-mono text-[var(--fg-muted)]">
                {selected.source ? <Badge>{t(SOURCE_BADGE[selected.source])}</Badge> : null}
                {selected.width && selected.height ? (
                  <Badge>
                    {selected.width}×{selected.height}
                  </Badge>
                ) : null}
                {selected.sizeBytes > 0 ? <Badge>{formatBytes(selected.sizeBytes)}</Badge> : null}
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="primary" shape="pill" onClick={() => void handleStage(selected)}>
                <ArrowRight className="h-3.5 w-3.5" />
                {t("studio.setInput")}
              </Button>
              <Button size="sm" variant="secondary" disabled={sendingToVision} onClick={() => void onSendToVision(galleryVisionSource(selected))}>
                <Eye className="h-3.5 w-3.5" />
                {t(sendingToVision ? "studio.sendingToVision" : "studio.sendToVision")}
              </Button>
              {metadata?.runRecord?.params && onRestoreRunParams ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const params = metadata.runRecord?.params;
                    if (!params) {
                      return;
                    }
                    onRestoreRunParams({
                      title: metadata.runRecord?.title || selected.filename,
                      positive: metadata.positive || metadata.runRecord?.positive || "",
                      negative: metadata.negative || metadata.runRecord?.negative || "",
                      workflowName: params.workflowName || metadata.workflowName || null,
                      overrides: params.overrides,
                      inputAssets: params.inputAssets,
                      seedUsed: typeof params.seedUsed === "number" ? params.seedUsed : undefined,
                      batchSize: params.batchSize,
                      collectionId: params.collectionId ?? metadata.collectionId ?? null,
                      sceneId: params.sceneId ?? metadata.sceneId ?? null,
                    });
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t("studio.restoreAllParams")}
                </Button>
              ) : null}
              {metadata?.positive || metadata?.negative ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onSendPromptToScene(metadata.positive, metadata.negative)}
                >
                  <Send className="h-3.5 w-3.5" />
                  {t("studio.extractPrompts")}
                </Button>
              ) : null}
              {selected.source === "local" ? (
                <Button size="sm" variant="destructive" onClick={() => void handleDelete(selected)}>
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>

            {metadata?.runRecord?.params || (metadata?.parameters && Object.keys(metadata.parameters).length > 0) ? (
              <RunParamsCard
                params={metadata?.runRecord?.params}
                fallbackParameters={metadata?.parameters}
                submissionId={metadata?.runRecord?.submissionId ?? metadata?.submissionId}
                state={metadata?.runRecord?.state}
                instanceName={metadata?.runRecord?.instanceName}
                compact
                onCopyText={(txt) => {
                  void copyText(txt);
                  onNotify(t("studio.copiedValue", { value: txt }));
                }}
              />
            ) : null}

            {metadata?.positive ? (
              <div className="space-y-1">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
                  {t("studio.positivePrompt")}
                </div>
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2 text-[11px] font-mono text-[var(--fg-primary)]">
                  {metadata.positive}
                </pre>
              </div>
            ) : null}
            {metadata?.negative ? (
              <div className="space-y-1">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
                  {t("studio.negativePrompt")}
                </div>
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2 text-[11px] font-mono text-[var(--fg-secondary)]">
                  {metadata.negative}
                </pre>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
