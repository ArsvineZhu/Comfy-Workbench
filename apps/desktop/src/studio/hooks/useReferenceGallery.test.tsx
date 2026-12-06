// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<Picker open scope="output" />));
    expect(container.textContent).toBe("output.png");
    await act(async () => root.render(<Picker open scope="input" />));
    expect(container.textContent).toBe("input.png");
    await act(async () => root.render(<Picker open={false} scope="input" />));
    await act(async () => root.render(<Picker open scope="output" />));
    expect(container.textContent).toBe("output.png");
    expect(listImages).toHaveBeenCalledTimes(3);

    await act(async () => { deferred.resolve?.(page("output", "new-cloud.png", 2)); });
    expect(container.textContent).toBe("new-cloud.png, output.png");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
