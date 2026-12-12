// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import type { WorkflowControlField } from "@/studio/contracts/workflow";
import { PreviewStage } from "./PreviewStage";

vi.mock("@/hooks/useNsfwGuard", () => ({
  useNsfwGuard: () => ({ blurEnabled: false, store: { seedVerdict: vi.fn(), requestCheck: vi.fn() } }),
  useNsfwVerdict: () => undefined,
}));

const DIMENSION_CONTROLS: WorkflowControlField[] = [
  {
    key: "size:width",
    nodeId: "size",
    inputName: "width",
    label: "Width",
    labelEn: "Width",
    group: "sampling",
    scope: "scene",
    kind: "int",
    defaultValue: 832,
    value: 832,
    advanced: false,
    bindingKey: "width",
  },
  {
    key: "size:height",
    nodeId: "size",
    inputName: "height",
    label: "Height",
    labelEn: "Height",
    group: "sampling",
    scope: "scene",
    kind: "int",
    defaultValue: 1216,
    value: 1216,
    advanced: false,
    bindingKey: "height",
  },
];

function createBaseProps() {
  return {
    onSendToVision: vi.fn(async () => true),
    sendingToVision: false,
    selectedWorkflow: "default.json",
    controls: DIMENSION_CONTROLS,
    values: { "size:width": 832, "size:height": 1216 },
    onPatchImage: vi.fn(),
    batchSize: 1,
    onChangeBatchSize: vi.fn(),
    inspectorOpen: false,
    onToggleInspector: vi.fn(),
    submitting: false,
    running: false,
    receiving: false,
    sseConnected: true,
    progress: null,
    livePreviewUrl: null,
    completedImages: [],
    onRun: vi.fn(),
    onInterrupt: vi.fn(),
    onResume: vi.fn(),
  };
}

describe("PreviewStage optical reveal integration", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
    host = document.createElement("div");
    document.body.append(host);
  });

  afterEach(() => {
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders aspect-matched optical wait canvas while running before first preview frame", async () => {
    const root = createRoot(host);
    try {
      await act(async () => root.render(
        <I18nProvider locale="en-US">
          <PreviewStage {...createBaseProps()} running livePreviewUrl={null} />
        </I18nProvider>,
      ));

      const waitCard = host.querySelector<HTMLElement>(".preview-stage__optical-wait");
      expect(waitCard).not.toBeNull();
      expect(Number(waitCard?.style.getPropertyValue("--optical-aspect-ratio"))).toBeCloseTo(832 / 1216, 4);
      const canvas = waitCard?.querySelector("canvas.preview-stage__optical-canvas");
      expect(canvas).not.toBeNull();
      expect(canvas?.getAttribute("data-fallback")).toBe("true");
      expect(host.querySelector(".preview-stage__optical-overlay")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders optical reveal overlay on top of live sampling image", async () => {
    const root = createRoot(host);
    try {
      await act(async () => root.render(
        <I18nProvider locale="en-US">
          <PreviewStage
            {...createBaseProps()}
            running
            livePreviewUrl="blob:live-frame"
            progress={{ value: 7, max: 28 }}
          />
        </I18nProvider>,
      ));

      expect(host.querySelector(".preview-stage__optical-wait")).toBeNull();
      const image = host.querySelector<HTMLImageElement>("img");
      expect(image?.getAttribute("src")).toBe("blob:live-frame");
      const overlay = host.querySelector<HTMLElement>(".preview-stage__optical-overlay");
      expect(overlay).not.toBeNull();
      expect(overlay?.querySelector("canvas.preview-stage__optical-canvas")).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders neither waiting card nor overlay when idle", async () => {
    const root = createRoot(host);
    try {
      await act(async () => root.render(
        <I18nProvider locale="en-US">
          <PreviewStage {...createBaseProps()} running={false} livePreviewUrl={null} />
        </I18nProvider>,
      ));

      expect(host.querySelector(".preview-stage__optical-wait")).toBeNull();
      expect(host.querySelector(".preview-stage__optical-overlay")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
