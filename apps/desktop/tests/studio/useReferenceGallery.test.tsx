// @vitest-environment jsdom
import { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StudioMediaListResponse } from "@comfy-workbench/protocol";
import { createWorkbenchQueryClient } from "@/api/http";
import { useReferenceGallery } from "@/studio/hooks/useReferenceGallery";

const { listImages } = vi.hoisted(() => ({ listImages: vi.fn() }));
vi.mock("@/api/http", async () => {
  const actual = await vi.importActual<typeof import("@/api/http")>("@/api/http");
  return {
    ...actual,
    workbenchApi: {
      ...actual.workbenchApi,
      studioMedia: {
        ...actual.workbenchApi.studioMedia,
        listImages,
      },
    },
  };
});

function page(scope: "output" | "input", filename: string, modifiedAt: number): StudioMediaListResponse {
  return {
    items: [{
      source: "stored",
      scope,
      name: filename,
      path: filename,
      width: 512,
      height: 512,
      mimeType: "image/png",
      updatedAt: new Date(modifiedAt * 1000).toISOString(),
      thumbUrl: "",
      mediaUrl: "",
      isNsfw: false,
      redacted: false,
    }],
    total: 1,
    offset: 0,
    limit: 24,
    hasMore: false,
    scope,
    source: "stored",
  };
}

it("shows stored references while cloud output is pending and reuses both tabs when reopened", async () => {
  const deferred: { resolve?: (response: StudioMediaListResponse) => void } = {};
  const remote = new Promise<StudioMediaListResponse>((resolve) => { deferred.resolve = resolve; });
  listImages.mockImplementation((params: { scope: "output" | "input"; source?: string }) => (
    params.source === "remote" ? remote : Promise.resolve(page(params.scope, `${params.scope}.png`, 1))
  ));
  function Picker({ open, scope }: { open: boolean; scope: "output" | "input" }) {
    const gallery = useReferenceGallery(open, scope, "http://127.0.0.1:8189");
    return <div>{gallery.loading ? "Loading" : gallery.items.map((item) => item.name).join(", ")}</div>;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  async function render(open: boolean, scope: "output" | "input") {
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
