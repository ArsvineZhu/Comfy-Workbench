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

    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN">
            <TooltipProvider>
              <StudioEnvironmentPopover
                instancesState={{
                  active: {
                    kind: "local",
                    name: "Local ComfyUI",
                    url: "http://127.0.0.1:8188",
                    online: false,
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
                      checkpoints: [],
                      loras: [],
                      hardware: [{ name: "NVIDIA L4", deviceType: "cuda", vramTotalBytes: 24 * 1024 * 1024 * 1024 }],
                    },
                  ],
                }}
                onSelectInstance={() => undefined}
                onOpenCompute={() => undefined}
                online={true}
                systemInfo={null}
                models={[]}
                jobs={[]}
                downloadingModelId={null}
                onOpenDataDir={() => undefined}
                onChangeVisionCompute={() => undefined}
                onDownloadModel={() => undefined}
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
    } finally {
      await act(async () => root.unmount());
    }
  });
});
