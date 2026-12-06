import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";
import { resolveBackendUrl } from "@/api/http";
import { type VisionSource, visionApi } from "@/api/vision";
import { SafeImage } from "@/components/SafeImage";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { CompactSearchInput } from "@/components/ui/search-input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useI18n } from "@/i18n";
import { nsfwCheckForAsset, nsfwCheckForStudioMedia } from "@/lib/nsfw";
import type { GalleryItem } from "@/studio/contracts/media";
import { galleryVisionSource } from "@/studio/lib/media";
import { studioQueries } from "@/studio/queries";

interface VisionGalleryPickerProps {
  activeInstanceUrl?: string;
  onSendToVision: (source: VisionSource) => Promise<boolean>;
  sending: boolean;
}

export function VisionGalleryPicker({ activeInstanceUrl = "", onSendToVision, sending }: VisionGalleryPickerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<GalleryItem["scope"] | "assets" | "remote">("output");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 150);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    if (!activeInstanceUrl && scope === "remote") setScope("output");
  }, [activeInstanceUrl, scope]);
  const gallery = useInfiniteQuery({
    ...studioQueries.gallery(scope === "input" ? "input" : "output", query, scope === "remote" ? activeInstanceUrl : "", scope === "remote" ? "remote" : "stored"),
    enabled: open && scope !== "assets" && (scope !== "remote" || Boolean(activeInstanceUrl)),
  });
  const stored = useQuery({ queryKey: ["assets", "stored"], queryFn: visionApi.listStoredAssets,
    enabled: open && scope === "assets", staleTime: 0 });
  const items = useMemo(() => gallery.data?.pages.flatMap((page) => page.items) ?? [], [gallery.data]);
  const storedAssets = (stored.data?.assets ?? []).filter((asset) =>
    !query || asset.sha256.includes(query.toLowerCase()) || asset.sourcePath.toLowerCase().includes(query.toLowerCase()));

  const pick = async (item: GalleryItem) => {
    if (await onSendToVision(galleryVisionSource(item))) setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="secondary" disabled={sending}>
          <FolderOpen className="h-3.5 w-3.5" /> {t("vision.pickGallery")}
        </Button>
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="flex max-h-[min(80dvh,48rem)] w-[min(92vw,52rem)] max-w-none flex-col overflow-hidden">
        <DialogTitle className="pr-8">{t("vision.galleryTitle")}</DialogTitle>
        <div className="flex flex-wrap items-center gap-2 pt-3">
          <SegmentedControl size="sm" value={scope} onValueChange={setScope} options={[
            { value: "output", label: t("studio.sourceOutput") },
            { value: "input", label: t("studio.sourceInput") },
            ...(activeInstanceUrl ? [{ value: "remote" as const, label: t("vision.cloudOutput") }] : []),
            { value: "assets", label: t("vision.savedAssets") },
          ]} />
          <CompactSearchInput value={search} onValueChange={setSearch} label={t("studio.searchImagePaths")} />
        </div>
        <div className="min-h-0 overflow-y-auto pt-3">
          {scope === "assets" ? (
            storedAssets.length ? <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
              {storedAssets.map((asset) => {
                const label = `${asset.width} × ${asset.height} · ${asset.sha256.slice(0, 8)}`;
                const check = nsfwCheckForAsset(asset.sha256);
                return <button key={asset.sha256} type="button" disabled={sending}
                  onClick={() => void onSendToVision({ sha256: asset.sha256 }).then((added) => { if (added) setOpen(false); })}
                  title={label} aria-label={label}
                  className="relative aspect-square overflow-hidden rounded-lg border border-[var(--border-hairline)] hover:border-[var(--geist-blue)] disabled:opacity-60">
                  <SafeImage src={resolveBackendUrl(asset.thumbUrl ?? asset.imageUrl)} alt="" check={check} nsfwKey={check.id}
                    knownVerdict={asset.nsfw ?? null} showBadge={false} loading="lazy" className="h-full w-full object-cover" />
                  <span className="absolute inset-x-0 bottom-0 truncate bg-black/70 px-1.5 py-1 text-left text-[10px] text-white">{label}</span>
                </button>;
              })}
            </div> : <div className="py-10 text-center text-xs text-[var(--fg-muted)]">{t(stored.isLoading ? "studio.loadingGallery" : stored.isError ? "studio.galleryUnavailable" : "studio.noGalleryImages")}</div>
          ) : items.length ? (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
              {items.map((item) => {
                const check = nsfwCheckForStudioMedia(item.scope, item.relativePath, item.localSha256, item.remote);
                return (
                  <button key={item.id} type="button" disabled={sending} onClick={() => void pick(item)}
                    title={item.filename} aria-label={item.filename}
                    className="relative aspect-square overflow-hidden rounded-lg border border-[var(--border-hairline)] hover:border-[var(--geist-blue)] disabled:opacity-60">
                    <SafeImage src={resolveBackendUrl(item.thumbUrl)} alt="" check={check} nsfwKey={check.id}
                      knownVerdict={item.nsfw ?? null} showBadge={false} loading="lazy" className="h-full w-full object-cover" />
                    <span className="absolute inset-x-0 bottom-0 truncate bg-black/70 px-1.5 py-1 text-left text-[10px] text-white">{item.filename}</span>
                  </button>
                );
              })}
            </div>
          ) : <div className="py-10 text-center text-xs text-[var(--fg-muted)]">{t(gallery.isLoading ? "studio.loadingGallery" : gallery.isError ? "studio.galleryUnavailable" : "studio.noGalleryImages")}</div>}
          {scope !== "assets" && gallery.hasNextPage ? (
            <div className="flex justify-center pt-3">
              <Button size="sm" variant="outline" disabled={gallery.isFetching} onClick={() => void gallery.fetchNextPage()}>
                {t(gallery.isFetching ? "studio.loading" : "studio.loadMore")}
              </Button>
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
