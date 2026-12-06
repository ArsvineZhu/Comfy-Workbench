// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import type { GalleryListResponse } from "@/studio/contracts/media";
import { VisionGalleryPicker } from "./VisionGalleryPicker";

const { listImages } = vi.hoisted(() => ({ listImages: vi.fn() }));
vi.mock("@/studio/api", () => ({ studioApi: { listGalleryImages: listImages } }));
vi.mock("@/components/SafeImage", () => ({ SafeImage: () => <img alt="" /> }));
vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it("opens stored images immediately without waiting for a slow cloud gallery", async () => {
  const page: GalleryListResponse = {
    items: [{ id: "output:test", scope: "output", filename: "local.png", subfolder: "",
      relativePath: "local.png", sizeBytes: 12, modifiedAt: 1, thumbUrl: "", imageUrl: "", hasMetadata: false }],
    total: 1, offset: 0, limit: 80, nextOffset: null,
  };
  listImages.mockImplementation((_scope, _query, _offset, _limit, options) =>
    options.source === "remote" ? new Promise<GalleryListResponse>(() => undefined) : Promise.resolve(page));
  const client = createWorkbenchQueryClient();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const click = async (text: string) => {
    const button = [...document.body.querySelectorAll("button")].find((item) => item.textContent?.includes(text));
    expect(button).toBeDefined();
    await act(async () => button?.click());
  };
  const settle = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <VisionGalleryPicker activeInstanceUrl="http://127.0.0.1:8189" onSendToVision={async () => true} sending={false} />
    </QueryClientProvider>));
    await click("vision.pickGallery");
    await settle();
    expect(document.body.textContent).toContain("local.png");
    expect(listImages).toHaveBeenCalledTimes(1);
    expect(listImages.mock.calls[0]?.[4].source).toBe("stored");
    await click("vision.cloudOutput");
    await settle();
    expect(listImages.mock.calls[1]?.[4].source).toBe("remote");
    await click("studio.sourceOutput");
    expect(document.body.textContent).toContain("local.png");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
