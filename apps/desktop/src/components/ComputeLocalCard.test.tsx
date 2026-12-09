// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { hubCatalog } from "@/i18n/hubCatalog";
import { ComputeSidebarCards } from "./ComputeLocalCard";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ComputeSidebarCards", () => {
  it("shows Stop Local button when local instance is running and renders checkpoint/lora counts only when defined", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onStopLocal = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN" messages={hubCatalog}>
            <ComputeSidebarCards
              status={{
                localManagedRunning: true,
                tunnel: { active: false, online: false },
                colabAuth: { authenticated: false },
                stageCatalog: { defaultProfile: "wai", profiles: [], models: [] },
                localConfig: {
                  mode: "managed",
                  installed: true,
                  comfyRoot: "C:\\ComfyUI",
                  listen: "127.0.0.1",
                  port: 8188,
                },
                instances: [],
              }}
              instances={[
                {
                  id: "local",
                  kind: "local",
                  name: "Local ComfyUI",
                  url: "http://127.0.0.1:8188",
                  online: true,
                  managed: true,
                  hardware: [],
                  checkpointCount: 3,
                  loraCount: 7,
                },
                {
                  id: "colab:l4",
                  kind: "colab",
                  name: "Colab (l4)",
                  url: "http://127.0.0.1:8189",
                  online: true,
                  managed: true,
                  hardware: [],
                },
              ]}
              isBusy={false}
              isJobRunning={false}
              onOpenUrl={() => undefined}
              onStartLocal={() => undefined}
              onStopLocal={onStopLocal}
              onSyncLocal={() => undefined}
            />
          </I18nProvider>,
        );
      });

      expect(container.textContent).toContain("Checkpoint 3");
      expect(container.textContent).toContain("LoRA 7");
      expect(container.textContent).not.toContain("Checkpoint 0");

      const disclosureBtn = [...container.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("本机 ComfyUI"),
      );
      expect(disclosureBtn).toBeDefined();
      await act(async () => {
        disclosureBtn?.click();
      });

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
});
