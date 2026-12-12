// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { hubCatalog } from "@/i18n/hubCatalog";
import { ComputeInstanceCard } from "./ComputeInstanceCard";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ComputeInstanceCard", () => {
  it("renders local instance scoped actions and invokes stop when running", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onStopLocal = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN" messages={hubCatalog}>
            <TooltipProvider>
              <ComputeInstanceCard
                instance={{
                  id: "local",
                  kind: "local",
                  name: "Local ComfyUI",
                  url: "http://127.0.0.1:8188",
                  online: true,
                  managed: true,
                  hardware: [],
                  checkpointCount: 3,
                  loraCount: 7,
                }}
                isActiveTarget={true}
                localConfig={{
                  mode: "managed",
                  installed: true,
                  comfyRoot: "C:\\ComfyUI",
                  listen: "127.0.0.1",
                  port: 8188,
                }}
                isBusy={false}
                isJobRunning={false}
                onSetActive={vi.fn()}
                onOpenUrl={vi.fn()}
                onStopLocal={onStopLocal}
                onSyncLocal={vi.fn()}
                onNotify={vi.fn()}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      expect(container.textContent).toContain("Checkpoint 3");
      expect(container.textContent).toContain("LoRA 7");
      expect(container.textContent).toContain("当前生图默认");

      const stopBtn = [...container.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("停止本机"),
      );
      expect(stopBtn).toBeDefined();
      await act(async () => {
        stopBtn?.click();
      });
      expect(onStopLocal).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders colab instance scoped actions including setActive and release", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onSetActive = vi.fn();
    const onRequestRelease = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN" messages={hubCatalog}>
            <TooltipProvider>
              <ComputeInstanceCard
                instance={{
                  id: "colab:comfy-a100",
                  kind: "colab",
                  name: "Colab (comfy-a100)",
                  sessionName: "comfy-a100",
                  url: "http://127.0.0.1:8189",
                  online: true,
                  managed: true,
                  hardware: [
                    {
                      name: "NVIDIA A100-SXM4-40GB",
                      deviceType: "cuda",
                      vramTotalBytes: 40 * 1024 * 1024 * 1024,
                    },
                  ],
                }}
                isActiveTarget={false}
                isBusy={false}
                isJobRunning={false}
                onSetActive={onSetActive}
                onOpenUrl={vi.fn()}
                onReconnectTunnel={vi.fn()}
                onHotSync={vi.fn()}
                onCreateShare={vi.fn()}
                onRequestRelease={onRequestRelease}
                onNotify={vi.fn()}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      expect(container.textContent).toContain("comfy-a100");
      expect(container.textContent).toContain("NVIDIA A100-SXM4-40GB · 40 GB");

      const useBtn = [...container.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("设为生图默认"),
      );
      await act(async () => {
        useBtn?.click();
      });
      expect(onSetActive).toHaveBeenCalledWith("http://127.0.0.1:8189");

      const releaseBtn = [...container.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("释放会话"),
      );
      await act(async () => {
        releaseBtn?.click();
      });
      expect(onRequestRelease).toHaveBeenCalledWith("comfy-a100");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
