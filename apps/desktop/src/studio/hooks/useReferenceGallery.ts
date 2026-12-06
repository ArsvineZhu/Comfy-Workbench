import { useEffect, useReducer } from "react";
import { studioApi } from "@/studio/api";
import type { GalleryItem } from "@/studio/contracts/media";

type Scope = GalleryItem["scope"];
type Page = {
  items?: GalleryItem[];
  expiresAt?: number;
  pending?: Promise<void>;
  failed?: boolean;
};

export const REFERENCE_GALLERY_LIMIT = 24;
const stored: Record<Scope, Page> = { input: {}, output: {} };
let cloud: { url: string; page: Page } | undefined;

function refresh(page: Page, scope: Scope, source: "stored" | "remote"): Promise<void> {
  if (page.pending) {
    return page.pending;
  }
  if (Date.now() < (page.expiresAt ?? 0)) {
    return Promise.resolve();
  }
  page.pending = studioApi.listRecentReferenceImages(scope, source, REFERENCE_GALLERY_LIMIT)
    .then(({ items }) => {
      page.items = items;
      page.failed = false;
      page.expiresAt = Date.now() + 5000;
    })
    .catch(() => { page.failed = true; })
    .finally(() => { page.pending = undefined; });
  return page.pending;
}

export function useReferenceGallery(open: boolean, scope: Scope, instanceUrl?: string) {
  const [, redraw] = useReducer((value: number) => value + 1, 0);
  const remote = scope === "output" && instanceUrl ? instanceUrl : undefined;

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    const update = () => { if (!cancelled) redraw(); };
    const localRequest = refresh(stored[scope], scope, "stored");
    void localRequest.then(() => {
      update();
      if (!cancelled && scope === "output") {
        void refresh(stored.input, "input", "stored");
      }
    });
    if (remote) {
      if (cloud?.url !== remote) {
        cloud = { url: remote, page: {} };
      }
      void refresh(cloud.page, "output", "remote").then(update);
    }
    return () => { cancelled = true; };
  }, [open, scope, remote]);

  const localPage = stored[scope];
  const remotePage = remote && cloud?.url === remote ? cloud.page : undefined;
  const localItems = localPage.items ?? [];
  const seen = new Set(localItems.map((item) => item.relativePath));
  const remoteItems = (remotePage?.items ?? []).filter((item) => !seen.has(item.relativePath));
  const items = [...localItems, ...remoteItems]
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .slice(0, REFERENCE_GALLERY_LIMIT);
  const waitingForStored = !localPage.items && (localPage.pending || !localPage.failed);
  const waitingForCloud = remote && !remotePage?.items && (remotePage?.pending || !remotePage?.failed);
  return {
    items,
    loading: items.length === 0 && Boolean(waitingForStored),
    loadingRemote: Boolean(waitingForCloud),
    unavailable: Boolean(localPage.failed || remotePage?.failed),
  };
}
