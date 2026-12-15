import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetDetail, AssetSummary } from "@comfy-workbench/protocol";
import * as ipc from "../../src/infra/ipc";
import { useWorkspaceNavigation } from "../../src/infra/navigation";
import { useSafetyShield } from "../../src/ui";
import { VisionWorkspaceView } from "../../src/domains/vision";
import { mountDomainView } from "./testHarness";

const SAMPLE_SHA = "a".repeat(64);
const INBOUND_SHA = "b".repeat(64);

const SUMMARY: AssetSummary = {
  sha256: SAMPLE_SHA,
  width: 1024,
  height: 1536,
  mimeType: "image/png",
  sizeBytes: 2_097_152,
  originKind: "imported",
  blobMissing: false,
  safety: { level: "unknown", blurred: true, score: 0, source: "none" },
  createdAt: "2026-12-14T00:00:00Z",
  updatedAt: "2026-12-14T00:00:00Z",
};

const DETAIL: AssetDetail = {
  summary: SUMMARY,
  autoTags: [{ category: "general", tag: "1girl", score: 0.94 }],
  userTags: [],
  effectiveTags: ["1girl"],
  palettes: [
    {
      isSubject: true,
      coverage: 0.62,
      averageHex: "#445566",
      selectedAverageHex: "#557799",
      swatches: [{ hex: "#557799", ratio: 0.62 }],
    },
  ],
  characterColors: [{ role: "hair", hex: "#2f3b52", ratio: 0.34 }],
  watermarks: [],
  watermarkCandidates: [{ x: 0.75, y: 0.85, w: 0.2, h: 0.1, confidence: 0.91 }],
  hasMask: true,
};

function VisionShieldProbe() {
  const { policy, toggleShield } = useSafetyShield();
  return (
    <div>
      <button type="button" onClick={toggleShield}>
        ToggleGlobalShield:{policy}
      </button>
      <VisionWorkspaceView initialAssetSha={SAMPLE_SHA} />
    </div>
  );
}

function VisionHandoffProbe() {
  const { sendToVision, inboundVisionSha, inboundDraft, space } = useWorkspaceNavigation();
  const [rerenderTick, setRerenderTick] = useState(0);
  return (
    <div>
      <button type="button" onClick={() => sendToVision(INBOUND_SHA)}>
        TriggerSendToVision
      </button>
      <button type="button" onClick={() => setRerenderTick((n) => n + 1)}>
        ForceRerender:{rerenderTick}
      </button>
      <span data-testid="inbound-sha-probe">{inboundVisionSha ?? "consumed"}</span>
      <span data-testid="nav-probe">
        {space}:{inboundDraft?.positive ?? ""}
      </span>
      <VisionWorkspaceView initialAssetSha={SAMPLE_SHA} />
    </div>
  );
}

describe("VisionWorkspaceView behavioral integration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("syncs global NSFW shield, uses unified canvas & result tabs, dispatches vision ops, and keeps sendToVision(sha) locked without snap-back", async () => {
    let safetyState: AssetSummary["safety"] = SUMMARY.safety;
    const callSpy = vi.spyOn(ipc, "callOp").mockImplementation(async (name, input) => {
      switch (name) {
        case "config.list":
          return [];
        case "models.visionSpecs":
          return {
            specs: [
              {
                key: "pixai-tagger",
                name: "PixAI Tagger",
                relPath: "pixai-tagger-v1.0/model_fp16.onnx",
                url: "https://example.invalid/pixai.onnx",
                sizeBytes: 992_000_000,
                installed: false,
              },
              {
                key: "u2net",
                name: "U2Net",
                relPath: "u2net/u2net.onnx",
                url: "https://example.invalid/u2net.onnx",
                sizeBytes: 176_000_000,
                installed: true,
              },
            ],
          };
        case "assets.list":
          return {
            items: [
              { ...SUMMARY, safety: safetyState },
              {
                ...SUMMARY,
                sha256: INBOUND_SHA,
                originKind: "generated",
                safety: { level: "questionable", blurred: true, score: 0.7, source: "pixai" },
              },
            ],
          };
        case "assets.get": {
          const sha = (input as { sha256: string }).sha256;
          return {
            ...DETAIL,
            effectiveTags: sha === INBOUND_SHA ? ["inbound_rooftop_girl"] : ["1girl"],
            summary: {
              ...SUMMARY,
              sha256: sha,
              safety:
                sha === SAMPLE_SHA
                  ? safetyState
                  : { level: "questionable", blurred: true, score: 0.7, source: "pixai" },
            },
          };
        }
        case "assets.tags.get": {
          const sha = (input as { sha256: string }).sha256;
          return {
            sha256: sha,
            autoTags: DETAIL.autoTags,
            userTags: [],
            effectiveTags: sha === INBOUND_SHA ? ["inbound_rooftop_girl"] : ["1girl"],
          };
        }
        case "dictionary.lookup":
          return {
            entries: { "1girl": { tag: "1girl", category: 0, count: 1000, zh: "1个女孩" } },
          };
        case "vision.nsfw.setOverride": {
          const payload = input as { sha256: string; level?: AssetSummary["safety"]["level"] };
          if (payload.level) {
            safetyState = {
              level: payload.level,
              blurred: payload.level !== "safe",
              score: payload.level === "explicit" ? 1 : 0,
              source: "manual",
            };
          } else {
            safetyState = SUMMARY.safety;
          }
          return safetyState;
        }
        case "vision.analyze":
          return {
            sha256: SAMPLE_SHA,
            provider: "CPUExecutionProvider",
            autoTags: DETAIL.autoTags,
            palettes: DETAIL.palettes,
            characterColors: DETAIL.characterColors,
            watermarkCandidates: DETAIL.watermarkCandidates,
            safety: SUMMARY.safety,
            skippedSteps: ["pixai-tagger"],
            hasMask: true,
          };
        case "vision.watermarks.detect":
          return { sha256: SAMPLE_SHA, confirmed: [], candidates: DETAIL.watermarkCandidates };
        case "vision.palette.recompute":
          return { sha256: SAMPLE_SHA, palettes: DETAIL.palettes };
        case "vision.unload":
          return { unloaded: ["watermark"] };
        default:
          throw new Error(`Unexpected op ${name}: ${JSON.stringify(input)}`);
      }
    });

    const view = await mountDomainView(<VisionShieldProbe />);
    try {
      expect(view.container.textContent).not.toContain("ques");
      expect(view.container.textContent).toContain("Suggestive");
      expect(view.container.querySelector(".hub-page-header")?.textContent).not.toContain(
        "1024×1024",
      );
      expect(view.container.querySelector('button[aria-label="Image Info"]')).not.toBeNull();
      expect(
        view.container.querySelector(".vision-inspector-col .grid-cols-2")?.textContent,
      ).toContain("Add to LoRA");

      const stageFrame = view.container.querySelector(".vision-stage-box");
      expect(stageFrame?.getAttribute("data-safety-mode")).toBe("blur");
      expect(
        view.container.querySelector('[data-testid="vision-failclosed-shield"]')?.textContent,
      ).toContain("Safety status unverified");

      await view.clickText("NSFW", true);
      expect(stageFrame?.getAttribute("data-safety-mode")).toBe("blackout");
      const explicitShield = view.container.querySelector(
        '[data-testid="vision-failclosed-shield"]',
      );
      expect(explicitShield?.textContent).toContain("NSFW content shielded");
      expect(explicitShield?.textContent).not.toContain("Safety status unverified");

      await view.clickText("Temporarily reveal");
      expect(view.container.querySelector(".safe-media__toggle--stage")?.textContent).toContain(
        "Hide",
      );
      expect(view.container.querySelector(".vision-preview__modes-row")?.textContent).not.toContain(
        "Hide",
      );

      await act(async () => {
        view.container
          .querySelector<HTMLButtonElement>('button[aria-label="Zoom Preview"]')
          ?.click();
      });
      await view.flush();
      const lightbox = document.body.querySelector(".ui-dialog--fullscreen");
      expect(lightbox).not.toBeNull();
      expect(lightbox?.querySelector('button[aria-label="Zoom in"]')).not.toBeNull();
      expect(lightbox?.querySelector('button[aria-label="Zoom out"]')).not.toBeNull();
      expect(lightbox?.querySelector('button[aria-label="Fit to screen"]')).not.toBeNull();
      await act(async () => {
        document.body.querySelector<HTMLButtonElement>(".ui-dialog__close")?.click();
      });
      await view.flush();

      await view.clickText("Hide", true);
      await view.clickText("ToggleGlobalShield:blur");
      expect(view.container.querySelector('[data-testid="vision-failclosed-shield"]')).toBeNull();
      await view.clickText("ToggleGlobalShield:show");
      expect(
        view.container.querySelector('[data-testid="vision-failclosed-shield"]'),
      ).not.toBeNull();

      const safetyButtons = Array.from(view.container.querySelectorAll("button")).map(
        (b) => b.textContent?.trim() ?? "",
      );
      expect(safetyButtons).toContain("Safe");
      expect(safetyButtons).toContain("Suggestive");
      expect(safetyButtons).toContain("NSFW");
      expect(safetyButtons).not.toContain("Check Policy");

      expect(view.container.textContent).toContain("PixAI Tagger");

      await view.clickText("Mark Safe");
      expect(callSpy).toHaveBeenCalledWith("vision.nsfw.setOverride", {
        sha256: SAMPLE_SHA,
        level: "safe",
      });
      await view.clickText("Restore Auto");
      expect(callSpy).toHaveBeenCalledWith("vision.nsfw.setOverride", { sha256: SAMPLE_SHA });

      expect(view.container.querySelectorAll('input[aria-label="Tag Threshold"]').length).toBe(1);
      expect(view.container.querySelectorAll('input[aria-label="Subject Threshold"]').length).toBe(
        1,
      );

      expect(view.container.textContent).toContain("Watermarks");
      await view.clickText("Analyze Image");
      expect(callSpy).toHaveBeenCalledWith("vision.analyze", {
        sha256: SAMPLE_SHA,
        preferGpu: true,
        force: false,
        targetMode: "auto",
      });

      await view.clickText("Colors");
      await view.clickText("Recompute Palette");
      expect(callSpy).toHaveBeenCalledWith("vision.palette.recompute", {
        sha256: SAMPLE_SHA,
        maskThreshold: 0.5,
        colorCount: 6,
        useSubjectMask: true,
      });

      await view.clickText("Watermarks (0)");
      await view.clickText("Check for watermarks");
      expect(callSpy).toHaveBeenCalledWith("vision.watermarks.detect", {
        sha256: SAMPLE_SHA,
        preferGpu: true,
      });

      await view.clickText("Unload ONNX");
      await view.clickText("Watermark Detector ONNX");
      expect(callSpy).toHaveBeenCalledWith("vision.unload", { modelKind: "watermark" });
    } finally {
      await view.unmount();
    }

    // Regression: already-mounted VisionWorkspaceView on SAMPLE_SHA receives sendToVision(INBOUND_SHA),
    // consumes inboundVisionSha, and stays locked on INBOUND_SHA across subsequent re-renders!
    const handoffView = await mountDomainView(<VisionHandoffProbe />);
    try {
      expect(callSpy).toHaveBeenCalledWith("assets.get", { sha256: SAMPLE_SHA });
      await handoffView.clickText("TriggerSendToVision");
      expect(
        handoffView.container.querySelector('[data-testid="inbound-sha-probe"]')?.textContent,
      ).toBe("consumed");
      expect(callSpy).toHaveBeenCalledWith("assets.get", { sha256: INBOUND_SHA });

      await handoffView.clickText("ForceRerender:0");
      await handoffView.clickText("ForceRerender:1");
      await handoffView.clickText("Send to Studio");
      expect(handoffView.container.querySelector('[data-testid="nav-probe"]')?.textContent).toBe(
        "studio:inbound_rooftop_girl",
      );
    } finally {
      await handoffView.unmount();
    }
  });
});
