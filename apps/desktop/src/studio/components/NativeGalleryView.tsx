import { useCallback, useEffect, useState } from "react";
import { ArrowRight, CloudDownload, ImagePlus, RefreshCw, RotateCcw, Send, Trash2 } from "lucide-react";
import type { ControlValue } from "@/api/history";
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
import type { GalleryItem, GallerySourceInfo, ImageMetadataResponse } from "@/studio/contracts/media";
import { stageGalleryItem } from "@/studio/lib/media";

interface NativeGalleryViewProps {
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

const SOURCE_BADGE: Record<string, string> = {
  local: "本机",
  remote: "云端",
  archived: "已归档",
};

export function NativeGalleryView({
  onSendPromptToScene,
  onRestoreRunParams,
  onUseAsWorkflowInput,
  onNotify,
}: NativeGalleryViewProps) {
  const [scope, setScope] = useState<"output" | "input">("output");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [sourceInfo, setSourceInfo] = useState<GallerySourceInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [selected, setSelected] = useState<GalleryItem | null>(null);
  const [metadata, setMetadata] = useState<ImageMetadataResponse | null>(null);

  const loadImages = useCallback(
    async (offset = 0) => {
      setLoading(true);
      try {
        const res = await studioApi.listGalleryImages(scope, query, offset, 80);
        setItems((prev) => (offset === 0 ? res.items : [...prev, ...res.items]));
        setTotal(res.total);
        setNextOffset(res.nextOffset);
        setSourceInfo(res.sourceInfo ?? null);
      } catch (err) {
        const notice = formatErrorNotice(err);
        onNotify(notice.message, "error", notice.detail);
      } finally {
        setLoading(false);
      }
    },
    [onNotify, query, scope],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => void loadImages(0), 120);
    return () => window.clearTimeout(timer);
  }, [loadImages]);

  const inspectItem = async (item: GalleryItem) => {
    setSelected(item);
    setMetadata(null);
    try {
      const meta = await studioApi.getImageMetadata(item.scope, item.relativePath, item.localSha256);
      setMetadata(meta);
    } catch (err) {
      if (item.source !== "archived") {
        const notice = formatErrorNotice(err);
        onNotify(notice.message, "error", notice.detail);
      }
    }
  };

  const handleStage = async (item: GalleryItem) => {
    try {
      const staged = await stageGalleryItem(item);
      onUseAsWorkflowInput(staged.widgetValue, staged.sha256 ?? item.localSha256 ?? null);
      onNotify(`已设为输入图: ${staged.filename}`);
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    }
  };

  const handleDelete = async (item: GalleryItem) => {
    try {
      await studioApi.deleteGalleryImage(item.scope, item.relativePath);
      setItems((prev) => prev.filter((x) => x.id !== item.id));
      if (selected?.id === item.id) {
        setSelected(null);
        setMetadata(null);
      }
      onNotify("图片已删除");
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    }
  };

  const handleSyncRemote = async () => {
    setSyncing(true);
    try {
      const res = await studioApi.syncGalleryOutputs();
      onNotify(`同步完成：新增 ${res.syncedCount} 张，跳过 ${res.skippedCount} 张已存在`);
      void loadImages(0);
    } catch (err) {
      const notice = formatErrorNotice(err);
      onNotify(notice.message, "error", notice.detail);
    } finally {
      setSyncing(false);
    }
  };

  const nsfwCheckFor = (item: GalleryItem) =>
    nsfwCheckForStudioMedia(item.scope, item.relativePath, item.localSha256);

  return (
    <div className="flex h-full flex-col min-h-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-4 py-2.5 shrink-0">
        <SegmentedControl
          size="sm"
          value={scope}
          onValueChange={setScope}
          options={[
            { value: "output", label: "生成输出" },
            { value: "input", label: "参考输入" },
          ]}
        />
        <div className="flex items-center gap-2 flex-1 max-w-md justify-end">
          <SearchInput value={query} onValueChange={setQuery} placeholder="搜索文件名或子目录…" />
          {scope === "output" && sourceInfo?.activeInstance?.online ? (
            <Button
              size="sm"
              variant="outline"
              disabled={syncing}
              onClick={() => void handleSyncRemote()}
              title="从当前在线 ComfyUI 拉取未下载的近期输出到本地并归档"
            >
              <CloudDownload className={cn("h-3.5 w-3.5", syncing && "animate-pulse")} />
              <span>{syncing ? "同步中" : "同步云端"}</span>
            </Button>
          ) : null}
          <label className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-xs hover:border-[var(--border-strong)] cursor-pointer">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>上传</span>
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
                      void loadImages(0);
                      onNotify(`已上传 ${file.name}`);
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
          <Button size="icon-sm" variant="ghost" onClick={() => void loadImages(0)} disabled={loading}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </Button>
        </div>
      </div>

      {sourceInfo ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-subtle)]/40 px-4 py-1.5 text-[11px] text-[var(--fg-muted)] shrink-0">
          <span>共 {total} 张</span>
          <Badge>本机 {sourceInfo.localCount}</Badge>
          {scope === "output" && sourceInfo.archivedCount > 0 ? (
            <Badge variant="blue">已归档 {sourceInfo.archivedCount}</Badge>
          ) : null}
          {scope === "output" && sourceInfo.remoteCount > 0 ? (
            <Badge variant="green">云端在线 {sourceInfo.remoteCount}</Badge>
          ) : null}
          <InfoTip
            text={`本机目录：${sourceInfo.localDir ?? "未配置"}\n已归档：Studio 运行完成后自动保存至便携目录；在线时可点击「同步云端」拉取其余历史出图。`}
          />
        </div>
      ) : null}

      <div className="flex flex-1 min-h-0 flex-col md:flex-row overflow-hidden">
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {items.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--fg-muted)]">
              {loading ? "加载图库中…" : "当前目录暂无图片"}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {items.map((item) => {
                const check = nsfwCheckFor(item);
                const srcTag = item.source ? SOURCE_BADGE[item.source] : null;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void inspectItem(item)}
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

          {nextOffset !== null ? (
            <div className="flex justify-center pt-1">
              <Button size="sm" variant="outline" disabled={loading} onClick={() => void loadImages(nextOffset)}>
                {loading ? "加载中…" : "加载更多"}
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
                {selected.source ? <Badge>{SOURCE_BADGE[selected.source] ?? selected.source}</Badge> : null}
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
                设为输入图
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
                  复现全部参数
                </Button>
              ) : null}
              {metadata?.positive || metadata?.negative ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onSendPromptToScene(metadata.positive, metadata.negative)}
                >
                  <Send className="h-3.5 w-3.5" />
                  提取提示词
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
                  onNotify(`已复制 ${txt}`);
                }}
              />
            ) : null}

            {metadata?.positive ? (
              <div className="space-y-1">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
                  正面提示词
                </div>
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-2 text-[11px] font-mono text-[var(--fg-primary)]">
                  {metadata.positive}
                </pre>
              </div>
            ) : null}
            {metadata?.negative ? (
              <div className="space-y-1">
                <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--fg-muted)]">
                  负面提示词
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
