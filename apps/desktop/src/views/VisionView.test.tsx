// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { hubCatalog } from "@/i18n/hubCatalog";
import { VisionView } from "./VisionView";

const api = vi.hoisted(() => ({
  listWorkspace: vi.fn(), fetchAssetDetail: vi.fn(), getWatermarks: vi.fn(),
  analyzeVisionAsset: vi.fn(), detectWatermarks: vi.fn(), saveWatermarkRegions: vi.fn(),
  getCharacterColors: vi.fn(), extractCharacterColors: vi.fn(),
}));
vi.mock("@/api/http", async () => {
  const actual = await vi.importActual<typeof import("@/api/http")>("@/api/http");
  return {
    ...actual,
    workbenchApi: {
      ...actual.workbenchApi,
      vision: {
        ...actual.workbenchApi.vision,
        listWorkspace: api.listWorkspace,
        getWatermarks: api.getWatermarks,
        detectWatermarks: api.detectWatermarks,
        saveWatermarkRegions: api.saveWatermarkRegions,
        getCharacterColors: api.getCharacterColors,
        extractCharacterColors: api.extractCharacterColors,
      },
    },
  };
});
vi.mock("@/api/vision", () => ({
  fetchAssetDetail: api.fetchAssetDetail,
  analyzeVisionAsset: api.analyzeVisionAsset,
}));
vi.mock("@/components/SafeImage", () => ({
  SafeImage: ({ alt }: { alt: string }) => <img alt={alt} />,
  SafeMediaFrame: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/VisionSubjectCanvas", () => ({ VisionSubjectCanvas: () => <div>preview</div> }));
vi.mock("@/components/ScreenCropModal", () => ({ ScreenCropModal: () => null }));
vi.mock("./VisionGalleryPicker", () => ({ VisionGalleryPicker: () => null }));

const asset = { sha256: "a".repeat(64), width: 600, height: 900,
  mimeType: "image/png", sizeBytes: 42, createdAt: "", updatedAt: "", inVisionWorkspace: true, imageUrl: "/sample" };
const palette = { isSubject: false, coverage: 1, averageHex: "#123456", selectedAverageHex: "#123456",
  swatches: [{ hex: "#123456", r: 18, g: 52, b: 86, fraction: 1 }] };

function setupResponses() {
  vi.resetAllMocks();
  api.listWorkspace.mockResolvedValue([asset]);
  api.fetchAssetDetail.mockResolvedValue({ asset, tags: [], palette: null });
  api.getWatermarks.mockResolvedValue({ maskRects: [], candidates: null });
  api.getCharacterColors.mockResolvedValue({ colors: null });
  api.saveWatermarkRegions.mockImplementation(async (_sha, maskRects) => maskRects);
}

function findButton(container: Element, label: string) {
  return [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(label));
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function TestPage() {
  const [notice, setNotice] = useState("");
  return <>
    <VisionView defaultVisionCompute="local" inboundSha={null} onConsumeInboundSha={() => undefined}
      onSendToVision={async () => true} sendingToVision={false} onNotify={(message) => setNotice(message)} />
    <div role="status">{notice}</div>
  </>;
}

it("shows colors and permits further analysis while a slow watermark check is still running", async () => {
  setupResponses();
  api.analyzeVisionAsset.mockResolvedValue({ asset, tags: [], palette });
  api.extractCharacterColors.mockResolvedValue({ colors: ["#DC4630"] });
  let finishWatermark: (result: { candidates: { x: number; y: number; w: number; h: number; confidence: number }[] }) => void = () => undefined;
  api.detectWatermarks.mockImplementation(() => new Promise((resolve) => { finishWatermark = resolve; }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><I18nProvider locale="en-US" messages={hubCatalog}>
      <TooltipProvider><TestPage /></TooltipProvider>
    </I18nProvider></QueryClientProvider>));
    await settle();
    const analyze = findButton(container, "Analyze Image");
    expect(analyze).toBeDefined();
    await act(async () => analyze?.click());
    await settle();
    expect(container.textContent).toContain("#DC4630");
    expect(analyze?.disabled).toBe(false);

    await act(async () => analyze?.click());
    await settle();
    expect(api.detectWatermarks).toHaveBeenCalledTimes(1);
    await act(async () => finishWatermark({ candidates: [{ x: 0.7, y: 0.8, w: 0.2, h: 0.1, confidence: 0.91 }] }));
    await act(async () => findButton(container, "Add all")?.click());
    await act(async () => findButton(container, "Save regions")?.click());
    await settle();
    expect(api.saveWatermarkRegions).toHaveBeenCalledWith(asset.sha256, [{ x: 0.7, y: 0.8, w: 0.2, h: 0.1 }]);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("reports color and image failures immediately even if watermark detection has not finished", async () => {
  setupResponses();
  let failImage: (error: Error) => void = () => undefined;
  let finishWatermark: (value: { candidates: [] }) => void = () => undefined;
  api.analyzeVisionAsset.mockImplementation(() => new Promise((_resolve, reject) => { failImage = reject; }));
  api.detectWatermarks.mockImplementation(() => new Promise((resolve) => { finishWatermark = resolve; }));
  api.extractCharacterColors.mockRejectedValue(new Error("No usable foreground"));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><I18nProvider locale="en-US" messages={hubCatalog}>
      <TooltipProvider><TestPage /></TooltipProvider>
    </I18nProvider></QueryClientProvider>));
    await settle();
    const analyze = findButton(container, "Analyze Image");
    await act(async () => analyze?.click());
    await settle();
    expect(container.textContent).toContain("No usable foreground");

    await act(async () => failImage(new Error("Tagger unavailable")));
    expect(container.textContent).toContain("Tagger unavailable");
    expect(analyze?.disabled).toBe(false);
    await act(async () => finishWatermark({ candidates: [] }));
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
