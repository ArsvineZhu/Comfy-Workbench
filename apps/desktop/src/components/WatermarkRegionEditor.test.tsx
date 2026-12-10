// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { WatermarkRegionEditor } from "./WatermarkRegionEditor";

const { detectWatermarks, getWatermarks } = vi.hoisted(() => ({
  detectWatermarks: vi.fn(), getWatermarks: vi.fn(),
}));
vi.mock("@/api/http", async () => {
  const actual = await vi.importActual<typeof import("@/api/http")>("@/api/http");
  return {
    ...actual,
    workbenchApi: {
      ...actual.workbenchApi,
      vision: { ...actual.workbenchApi.vision, detectWatermarks, getWatermarks },
    },
  };
});
vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/SafeImage", () => ({ SafeMediaFrame: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

it("keeps detector suggestions separate until they are accepted and preserves hand-drawn regions", async () => {
  const hand = { x: 0.05, y: 0.05, w: 0.1, h: 0.1 };
  const suggestion = { x: 0.7, y: 0.8, w: 0.2, h: 0.1, confidence: 0.91 };
  detectWatermarks.mockResolvedValue({ candidates: [suggestion] });
  getWatermarks.mockResolvedValue({ maskRects: [hand], candidates: null });
  const changed = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}>
      <WatermarkRegionEditor sha256="a" imageUrl="image.png" alt="sample"
        rects={[hand]} disabled={false} onChange={changed} />
    </QueryClientProvider>));
    const click = async (text: string) => {
      const button = [...container.querySelectorAll("button")].find((item) => item.textContent?.includes(text));
      expect(button).toBeDefined();
      await act(async () => button?.click());
    };
    await click("vision.watermark.detect");
    expect(changed).not.toHaveBeenCalled();
    await click("vision.watermark.acceptAll");
    expect(changed).toHaveBeenCalledWith([hand, { x: 0.7, y: 0.8, w: 0.2, h: 0.1 }]);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
