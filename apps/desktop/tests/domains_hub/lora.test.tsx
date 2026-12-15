import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoraProjectDetail, ProposalView } from "@comfy-workbench/protocol";
import * as ipc from "../../src/infra/ipc";
import { LoraWorkspaceView } from "../../src/domains/lora";
import { mountDomainView } from "./testHarness";

const DETAIL: LoraProjectDetail = {
  summary: {
    name: "arsvine_vpred_style",
    preset: "locon",
    baseModel: "NoobAI-XL-vpred-v1.0.safetensors",
    predictionType: "vpred",
    triggerWord: "arsvine_style",
    revision: "rev_1",
    itemCount: 1,
    excludedCount: 0,
    createdAt: "2026-12-14T00:00:00Z",
    updatedAt: "2026-12-14T00:00:00Z",
  },
  config: {
    targetSteps: 1800,
    effectiveBatch: 4,
    networkDim: 32,
    networkAlpha: 16,
    convDim: 16,
    convAlpha: 8,
    unetLr: 0.0002,
  },
  items: [
    {
      sha256: "c".repeat(64),
      groupFolder: "default",
      width: 1024,
      height: 1024,
      effectiveTags: ["arsvine_style", "1girl"],
      excluded: false,
      maskRects: [{ x: 0.8, y: 0.85, w: 0.15, h: 0.1 }],
      safety: { level: "safe", blurred: false, score: 0.01, source: "pixai" },
    },
  ],
};

const PROPOSAL: ProposalView = {
  id: "prop-lora-1",
  number: 7,
  tokenId: "tok_1",
  tokenName: "CuratorAgent",
  op: "lora.items.batchTag",
  inputJson: "{}",
  resource: { kind: "loraProject", id: "arsvine_vpred_style" },
  baseRevision: "rev_1",
  title: "Add lighting tags",
  summary: "+dappled_sunlight",
  status: "open",
  canRevert: true,
  createdAt: "2026-12-14T00:00:00Z",
};

describe("LoraWorkspaceView behavioral integration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("displays NoobAI-XL V-Pred 1.0 flags, merges Agent proposals, audits/calibrates dataset, forwards remote checkpoint to lora.colab.sync, and triggers RiskProtected Colab training", async () => {
    const callSpy = vi.spyOn(ipc, "callOp").mockImplementation(async (name) => {
      switch (name) {
        case "lora.projects.list":
          return [DETAIL.summary];
        case "lora.projects.get":
          return DETAIL;
        case "lora.baseModels":
          return [];
        case "dictionary.lookup":
          return { entries: {} };
        case "proposal.list":
          return [PROPOSAL];
        case "proposal.merge":
          return { ...PROPOSAL, status: "merged" };
        case "lora.audit":
          return {
            projectName: "arsvine_vpred_style",
            activeItems: 24,
            excludedItems: 0,
            maskedItems: 6,
            topTags: [],
            bucketCounts: { "1024x1024": 24 },
            findings: [],
          };
        case "lora.calibrate":
          return {
            projectName: "arsvine_vpred_style",
            meanL: 64.2,
            meanA: 3.1,
            meanB: -2.4,
            regimeCounts: { daylight: 18 },
            findings: [],
          };
        case "lora.colab.readiness":
          return {
            projectName: "arsvine_vpred_style",
            authenticated: true,
            sessionAvailable: true,
            sessionName: "comfy-l4",
            driveMounted: true,
            venvReady: true,
            sdScriptsReady: true,
            baseModelReady: true,
            gpuName: "NVIDIA L4",
            vramFreeMib: 21500,
            vramTotalMib: 23040,
            trainRunning: false,
            remoteCheckpoints: [
              "arsvine_vpred_style-step000900.safetensors",
              "arsvine_vpred_style-step001800.safetensors",
            ],
          };
        case "lora.colab.sync":
          return {
            projectName: "arsvine_vpred_style",
            remoteCheckpoints: [
              "arsvine_vpred_style-step000900.safetensors",
              "arsvine_vpred_style-step001800.safetensors",
            ],
            syncedCheckpoint: "arsvine_vpred_style-step000900.safetensors",
          };
        case "lora.prepare":
          return {
            projectName: "arsvine_vpred_style",
            outputDir: "/out",
            subsetDir: "/out/sub",
            datasetConfigPath: "/ds.toml",
            trainConfigPath: "/tr.toml",
            activeImages: 24,
            maskedImages: 6,
            alphaMaskEnabled: true,
            maskedLossEnabled: true,
          };
        case "lora.plan":
          return {
            projectName: "arsvine_vpred_style",
            preset: "locon",
            baseModel: "NoobAI-XL-vpred-v1.0.safetensors",
            predictionType: "vpred",
            vramTier: "24GB",
            imageCount: 24,
            batchSize: 4,
            gradAccum: 1,
            stepsPerEpoch: 6,
            epochs: 300,
            totalSteps: 1800,
            lrWarmupSteps: 90,
            saveEveryNEpochs: 50,
            networkDim: 32,
            networkAlpha: 16,
            convDim: 16,
            convAlpha: 8,
            unetLr: 0.0002,
            textEncoderLr: 0.00005,
            optimizer: "AdamW8bit",
            gradientCheckpointing: true,
            maskedLoss: true,
            vParameterization: true,
            zeroTerminalSnr: true,
            scaleVPredLossLikeNoisePred: true,
          };
        case "lora.colab.train":
          return {
            id: "job-train-1",
            kind: "lora.colab.train",
            domain: "remoteSession",
            label: "Train LoCon",
            status: "awaitingApproval",
            callerId: "tok_1",
            traceId: "tr_1",
            createdAt: "2026-12-14T00:00:00Z",
            updatedAt: "2026-12-14T00:00:00Z",
          };
        default:
          throw new Error(`Unexpected op ${name}`);
      }
    });

    const view = await mountDomainView(<LoraWorkspaceView />);
    try {
      const strip =
        view.container.querySelector('[data-testid="noobai-vpred-indicators"]')?.textContent ?? "";
      expect(strip).toContain("NoobAI-XL V-Pred 1.0");
      expect(strip).toContain("vParameterization: ON");
      expect(strip).toContain("zeroTerminalSnr: ON");
      expect(strip).toContain("scaleVPredLossLikeNoisePred: ON");
      await view.clickText("Merge", true);
      expect(callSpy).toHaveBeenCalledWith("proposal.merge", { id: "prop-lora-1" });

      const clickTab = async (idx: number) => {
        await act(async () => {
          view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[idx]?.click();
        });
        await view.flush();
      };
      await clickTab(1);
      await view.clickText("Audit", true);
      expect(callSpy).toHaveBeenCalledWith("lora.audit", { projectName: "arsvine_vpred_style" });

      await clickTab(2);
      await view.clickText("Run Lab Calibration", true);
      expect(callSpy).toHaveBeenCalledWith("lora.calibrate", {
        projectName: "arsvine_vpred_style",
      });

      await clickTab(3);
      await view.clickText("Prepare", true);
      await view.clickText("Plan", true);
      await view.clickText("Train", true);
      expect(callSpy).toHaveBeenCalledWith("lora.prepare", {
        projectName: "arsvine_vpred_style",
        vramMib: 23040,
      });
      expect(callSpy).toHaveBeenCalledWith("lora.plan", {
        projectName: "arsvine_vpred_style",
        vramMib: 23040,
      });
      expect(callSpy).toHaveBeenCalledWith("lora.colab.train", {
        projectName: "arsvine_vpred_style",
        sessionName: "comfy-l4",
        vramMib: 23040,
        resume: false,
      });

      // Select specific remote checkpoint and verify it forwards into lora.colab.sync
      const ckptSelectTrigger = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="Checkpoint"]',
      );
      expect(ckptSelectTrigger).not.toBeNull();
      await act(async () => {
        ckptSelectTrigger?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        );
      });
      await view.flush();
      const ckptOption = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="option"]'),
      ).find((el) => el.textContent?.includes("step000900"));
      expect(ckptOption).toBeTruthy();
      await act(async () => {
        ckptOption?.click();
      });
      await view.flush();

      await view.clickText("Deploy to ComfyUI", true);
      expect(callSpy).toHaveBeenCalledWith("lora.colab.sync", {
        projectName: "arsvine_vpred_style",
        sessionName: "comfy-l4",
        checkpoint: "arsvine_vpred_style-step000900.safetensors",
      });
    } finally {
      await view.unmount();
    }
  });
});
