// @vitest-environment jsdom
import { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import type { GalleryItem, GalleryListResponse } from "@/studio/contracts/media";
import { useReferenceGallery } from "./useReferenceGallery";

const { listImages } = vi.hoisted(() => ({ listImages: vi.fn() }));
vi.mock("@/studio/api", () => ({ studioApi: { listRecentReferenceImages: listImages } }));

function page(scope: GalleryItem["scope"], filename: string, modifiedAt: number): GalleryListResponse {
  return {
    items: [{
      id: `${scope}:${filename}`, scope, filename, subfolder: "", relativePath: filename,
      sizeBytes: 0, modifiedAt, thumbUrl: "", imageUrl: "", hasMetadata: false,
    }],
    total: 1, offset: 0, limit: 24, nextOffset: null,
  };
}

it("shows stored references while cloud output is pending and reuses both tabs when reopened", async () => {
  const deferred: { resolve?: (response: GalleryListResponse) => void } = {};
  const remote = new Promise<GalleryListResponse>((resolve) => { deferred.resolve = resolve; });
  listImages.mockImplementation((scope: GalleryItem["scope"], source: string) => (
    source === "remote" ? remote : Promise.resolve(page(scope, `${scope}.png`, 1))
  ));
  function Picker({ open, scope }: { open: boolean; scope: GalleryItem["scope"] }) {
    const gallery = useReferenceGallery(open, scope, "http://127.0.0.1:8189");
    return <div>{gallery.loading ? "Loading" : gallery.items.map((item) => item.filename).join(", ")}</div>;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  async function render(open: boolean, scope: GalleryItem["scope"]) {
    await act(async () => root.render(<QueryClientProvider client={client}><Picker open={open} scope={scope} /></QueryClientProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await render(true, "output");
    expect(container.textContent).toBe("output.png");
    await render(true, "input");
    expect(container.textContent).toBe("input.png");
    await render(false, "input");
    await render(true, "output");
    expect(container.textContent).toBe("output.png");
    expect(listImages).toHaveBeenCalledTimes(3);

    await act(async () => { deferred.resolve?.(page("output", "new-cloud.png", 2)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toBe("new-cloud.png, output.png");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
