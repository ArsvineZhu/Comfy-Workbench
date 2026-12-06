// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { TooltipProvider } from "@/components/ui/tooltip";
import { VisionView } from "./VisionView";

const api = vi.hoisted(() => ({
  listAssets: vi.fn(), getAssetDetail: vi.fn(), getWatermarkRegions: vi.fn(),
  analyzeAsset: vi.fn(), detectWatermarks: vi.fn(), saveWatermarkRegions: vi.fn(),
  getCharacterColors: vi.fn(), extractCharacterColors: vi.fn(),
}));
vi.mock("@/api/vision", () => ({ visionApi: api }));
vi.mock("@/i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: "zh-CN" }) }));
vi.mock("@/components/SafeImage", () => ({
  SafeImage: ({ alt }: { alt: string }) => <img alt={alt} />,
  SafeMediaFrame: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/VisionSubjectCanvas", () => ({ VisionSubjectCanvas: () => <div>preview</div> }));
vi.mock("@/components/VisionResultsPanel", () => ({ VisionResultsPanel: ({ detail, characterColors, onExtractCharacterColors }: {
  detail: { palette?: { averageHex: string } | null } | null;
  characterColors: string[] | null;
  onExtractCharacterColors: () => void;
}) => <div>{detail?.palette?.averageHex ?? "results"}{characterColors?.join(",")}
  <button onClick={onExtractCharacterColors}>extract colors</button></div> }));
vi.mock("@/components/ScreenCropModal", () => ({ ScreenCropModal: () => null }));
vi.mock("./VisionGalleryPicker", () => ({ VisionGalleryPicker: () => null }));

it("runs watermark detection with image analysis and offers the result for review", async () => {
  const asset = { sha256: "a".repeat(64), sourcePath: "sample.png", width: 600, height: 900,
    mimeType: "image/png", sizeBytes: 42, createdAt: "", updatedAt: "", imageUrl: "/sample", maskUrl: null };
  const suggestion = { x: 0.7, y: 0.8, w: 0.2, h: 0.1, confidence: 0.91 };
  api.listAssets.mockResolvedValue({ assets: [asset] });
  api.getAssetDetail.mockResolvedValue({ asset, tags: [], palette: null });
  api.getWatermarkRegions.mockResolvedValue({ maskRects: [], candidates: null });
  api.getCharacterColors.mockResolvedValue({ colors: null });
  api.extractCharacterColors.mockResolvedValue({ colors: ["#DC4630"] });
  api.saveWatermarkRegions.mockImplementation(async (_sha, maskRects) => ({ maskRects }));
  api.analyzeAsset.mockResolvedValue({ asset, tags: [], palette: { averageHex: "#123456" } });
  let finishDetection: (result: { candidates: typeof suggestion[] }) => void = () => undefined;
  api.detectWatermarks.mockImplementation(() => new Promise((resolve) => { finishDetection = resolve; }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  const notify = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>
      <VisionView defaultVisionCompute="local" inboundSha={null} onConsumeInboundSha={() => undefined}
        onSendToVision={async () => true} sendingToVision={false} onNotify={notify} />
    </TooltipProvider></QueryClientProvider>));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const button = [...container.querySelectorAll("button")].find((element) => element.textContent?.includes("vision.inspector.analyze"));
    expect(button).toBeDefined();
    await act(async () => button?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.analyzeAsset).toHaveBeenCalledWith(asset.sha256, expect.anything());
    expect(api.detectWatermarks).toHaveBeenCalledWith(asset.sha256);
    expect(api.extractCharacterColors).toHaveBeenCalledWith(asset.sha256);
    expect(container.textContent).toContain("#123456");
    expect(container.textContent).toContain("#DC4630");
    await act(async () => finishDetection({ candidates: [suggestion] }));
    expect(container.textContent).toContain("vision.watermark.suggestions");
    const findButton = (text: string) => [...container.querySelectorAll("button")].find((element) => element.textContent?.includes(text));
    await act(async () => findButton("vision.watermark.acceptAll")?.click());
    await act(async () => findButton("vision.watermark.save")?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const editButton = findButton("vision.watermark.edit");
    expect(editButton?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => editButton?.click());
    api.detectWatermarks.mockResolvedValueOnce({ candidates: [suggestion] });
    await act(async () => button?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(editButton?.getAttribute("aria-pressed")).toBe("false");
    const watermarkSwitch = container.querySelector<HTMLButtonElement>('button[aria-label="vision.watermark.enable"]');
    expect(watermarkSwitch).not.toBeNull();
    await act(async () => watermarkSwitch?.click());
    api.detectWatermarks.mockClear();
    await act(async () => button?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(api.detectWatermarks).not.toHaveBeenCalled();
    await act(async () => watermarkSwitch?.click());
    api.analyzeAsset.mockResolvedValueOnce({ asset, tags: [], palette: { averageHex: "#abcdef" } });
    api.detectWatermarks.mockRejectedValueOnce(new Error("offline"));
    await act(async () => button?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("#abcdef");
    expect(notify).toHaveBeenCalledWith("vision.watermark.analysisError", "error");
    api.extractCharacterColors.mockRejectedValueOnce(new Error("no foreground"));
    await act(async () => findButton("extract colors")?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("#DC4630");
    expect(notify).toHaveBeenCalledWith("vision.results.characterColorsError", "error");
    let finishImage: (value: unknown) => void = () => undefined;
    api.analyzeAsset.mockImplementationOnce(() => new Promise((resolve) => { finishImage = resolve; }));
    api.detectWatermarks.mockResolvedValueOnce({ candidates: [{ x: 0.1, y: 0.1, w: 0.1, h: 0.1, confidence: 0.8 }] });
    await act(async () => button?.click());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(editButton?.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("vision.watermark.suggestions");
    await act(async () => finishImage({ asset, tags: [], palette: null }));
  } finally {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
