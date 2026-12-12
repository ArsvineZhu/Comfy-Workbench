// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { hubCatalog } from "@/i18n/hubCatalog";
import { LoraColabPanel } from "./LoraColabPanel";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("LoraColabPanel", () => {
  it("selects and submits raw sessionName rather than UI display name", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const onAutoTrain = vi.fn();
    const onTriggerAction = vi.fn();

    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN" messages={hubCatalog}>
            <TooltipProvider>
              <LoraColabPanel
                preset="locon"
                targetSteps={1600}
                gpu="L4"
                planSummary={null}
                colabInstances={[
                  {
                    id: "colab:comfy-a100",
                    kind: "colab",
                    name: "Colab (comfy-a100)",
                    sessionName: "comfy-a100",
                    url: "",
                    online: false,
                    managed: true,
                    hardware: [{ name: "A100", deviceType: "GPU" }],
                  },
                ]}
                readiness={null}
                readinessLoading={false}
                activeJob={null}
                onAutoTrain={onAutoTrain}
                onAttachTrain={() => undefined}
                onRefreshReadiness={() => undefined}
                onOpenConsole={() => undefined}
                onTriggerAction={onTriggerAction}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      const autoTrainBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("一键云端训练"),
      );
      expect(autoTrainBtn).toBeTruthy();
      await act(async () => {
        autoTrainBtn?.click();
      });

      const confirmBtn = Array.from(document.body.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("开始训练"),
      );
      expect(confirmBtn).toBeTruthy();
      await act(async () => {
        confirmBtn?.click();
      });

      expect(onAutoTrain).toHaveBeenCalledTimes(1);
      expect(onAutoTrain.mock.calls[0]?.[0]).toMatchObject({
        session: "comfy-a100",
      });
      expect(onAutoTrain.mock.calls[0]?.[0]?.session).not.toContain("Colab (");

      const advancedBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("分步训练控制"),
      );
      expect(advancedBtn).toBeTruthy();
      await act(async () => {
        advancedBtn?.click();
      });

      for (const [label, action] of [
        ["1. 推送数据集", "push"],
        ["2. 初始化环境", "setup"],
      ] as const) {
        const actionBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
          btn.textContent?.includes(label),
        );
        expect(actionBtn).toBeTruthy();
        await act(async () => {
          actionBtn?.click();
        });
        expect(onTriggerAction).toHaveBeenCalledWith(action, expect.objectContaining({ session: "comfy-a100" }));
      }

      const deployBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("部署权重到 ComfyUI"),
      );
      expect(deployBtn).toBeTruthy();
      await act(async () => {
        deployBtn?.click();
      });
      expect(onTriggerAction).toHaveBeenCalledWith("deploy", expect.objectContaining({ session: "comfy-a100" }));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("shows live remote training banner with primary attach CTA when remote train is active", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const onAttachTrain = vi.fn();

    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN" messages={hubCatalog}>
            <TooltipProvider>
              <LoraColabPanel
                preset="locon"
                targetSteps={2000}
                gpu="A100"
                planSummary={{
                  projectName: "FemmeSoule_LoCon",
                  preset: "locon",
                  baseModel: "wai.safetensors",
                  predictionType: "eps",
                  triggerWord: "femmesoule",
                  vramGb: 40,
                  imageCount: 38,
                  networkDim: 32,
                  networkAlpha: 16,
                  convDim: 16,
                  convAlpha: 8,
                  resolution: 1024,
                  batchSize: 4,
                  gradAccum: 1,
                  stepsPerEpoch: 10,
                  maxTrainSteps: 2000,
                  epochs: 200,
                  lrWarmupSteps: 100,
                  learningRate: 0.00015,
                  textEncoderLr: 0,
                  optimizer: "AdamW",
                  lrScheduler: "cosine",
                  saveEveryNEpochs: 17,
                  maskedLoss: false,
                  gradientCheckpointing: true,
                  scaleVPredLoss: false,
                  seed: 42,
                  keepLastNStates: 2,
                }}
                colabInstances={[]}
                readiness={{
                  projectName: "FemmeSoule_LoCon",
                  preset: "locon",
                  baseModel: "wai.safetensors",
                  predictionType: "eps",
                  rawItemCount: 38,
                  activeItemCount: 38,
                  authenticated: true,
                  sessionAvailable: true,
                  sessionName: "comfy-a100",
                  sessions: ["comfy-a100"],
                  driveMounted: true,
                  venvReady: true,
                  sdScriptsReady: true,
                  baseModelReady: true,
                  gpuName: "NVIDIA A100-SXM4-40GB",
                  vramUsedMib: 16000,
                  vramFreeMib: 24576,
                  vramTotalMib: 40960,
                  comfyRunning: true,
                  comfyQueueRunning: 0,
                  trainRunning: true,
                  remoteCheckpoints: [],
                  trainProgress: {
                    stage: "train",
                    resumed: false,
                    resumeBaseStep: 0,
                    epoch: 80,
                    totalEpochs: 200,
                    step: 2168,
                    totalSteps: 5400,
                    secPerIt: 2.1,
                    etaSeconds: 6780,
                    updatedAt: "2026-12-10T11:05:00Z",
                  },
                  preflight: {
                    uvReady: true,
                    workerReady: true,
                    sshClient: { ready: true, path: "ssh" },
                    sshKey: { ready: true, path: ".ssh/id_ed25519" },
                    googleAuth: { authenticated: true, detail: "" },
                    hfTokenConfigured: false,
                    manifestReady: true,
                  },
                  detail: "",
                }}
                readinessLoading={false}
                activeJob={null}
                onAutoTrain={() => undefined}
                onAttachTrain={onAttachTrain}
                onRefreshReadiness={() => undefined}
                onOpenConsole={() => undefined}
                onTriggerAction={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      expect(container.textContent).toContain("38 张 · Batch 4 · LOCON 32/16 · 目标 2000 步");
      expect(container.textContent).toContain("远端训练运行中 · comfy-a100");
      expect(container.textContent).toContain("E80/200 · 2168/5400 (40%)");
      expect(container.textContent).not.toContain("Colab runtime reachable");

      const attachBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("接管远端日志"),
      );
      expect(attachBtn).toBeDefined();
      await act(async () => {
        attachBtn?.click();
      });
      expect(onAttachTrain).toHaveBeenCalledWith("comfy-a100");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
