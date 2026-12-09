// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { StudioEnvironmentPopover } from "./StudioEnvironmentPopover";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StudioEnvironmentPopover", () => {
  it("shows 离线 when the active instance is offline and formats vramTotalBytes when open", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);

    const onVerifyModel = vi.fn();
    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN">
            <TooltipProvider>
              <StudioEnvironmentPopover
                instancesState={{
                  active: {
                    id: "local",
                    kind: "local",
                    name: "Local ComfyUI",
                    url: "http://127.0.0.1:8188",
                    online: false,
                    managed: true,
                    hardware: [],
                  },
                  instances: [
                    {
                      id: "colab:comfy-l4",
                      kind: "colab",
                      name: "Colab (comfy-l4)",
                      sessionName: "comfy-l4",
                      url: "http://127.0.0.1:8188",
                      online: true,
                      managed: true,
                      hardware: [{ name: "NVIDIA L4", deviceType: "cuda", vramTotalBytes: 24 * 1024 * 1024 * 1024 }],
                    },
                  ],
                }}
                onSelectInstance={() => undefined}
                onOpenCompute={() => undefined}
                online={true}
                systemInfo={null}
                models={[
                  {
                    id: "pixai-tagger",
                    name: "PixAI Tagger v0.9",
                    kind: "onnx",
                    group: "vision",
                    subDest: "vision",
                    saveAs: "pixai.onnx",
                    source: "hf",
                    actualBytes: 1024,
                    status: "OK",
                    optional: false,
                  },
                ]}
                jobs={[]}
                downloadingModelId={null}
                onOpenDataDir={() => undefined}
                onChangeVisionCompute={() => undefined}
                onDownloadModel={() => undefined}
                onVerifyModel={onVerifyModel}
                onOpen={() => undefined}
                onRefresh={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      const trigger = container.querySelector("button");
      expect(trigger?.textContent).toContain("离线");
      expect(trigger?.textContent).not.toContain("Local ComfyUI");

      await act(async () => {
        trigger?.click();
      });
      expect(document.body.textContent).toContain("NVIDIA L4 · 24 GB");

      const verifyBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="校验模型 PixAI Tagger v0.9"]');
      expect(verifyBtn).not.toBeNull();
      expect(verifyBtn?.textContent).toContain("校验");
      await act(async () => {
        verifyBtn?.click();
      });
      expect(onVerifyModel).toHaveBeenCalledExactlyOnceWith("pixai-tagger");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
