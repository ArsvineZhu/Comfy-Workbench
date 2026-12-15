import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  OperationInput,
  OperationName,
  OperationOutput,
  PreviewCompileOutput,
  PromptCollection,
  SafetyView,
  TaggedEvent,
} from "@comfy-workbench/protocol";
import { StudioWorkspaceView } from "../../src/domains/studio";
import { I18nProvider } from "../../src/infra/i18n";
import {
  WorkspaceNavigationProvider,
  useWorkspaceNavigation,
  type WorkspaceNavigationState,
} from "../../src/infra/navigation";
import { WorkbenchEventSync } from "../../src/infra/query";
import { SafetyShieldProvider } from "../../src/ui";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
Element.prototype.scrollIntoView ??= () => {};

const callOpMock = vi.fn();
vi.mock("../../src/infra/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/infra/ipc")>();
  return {
    ...actual,
    callOp: <N extends OperationName>(name: N, input: OperationInput<N>) => callOpMock(name, input),
    subscribeEvents: (_fn: (ev: TaggedEvent) => void) => () => {},
  };
});

const SAFE_SAFETY: SafetyView = {
  level: "safe",
  blurred: false,
  score: 0.01,
  source: "pixai",
};

const REF_SHA = "sha_ref_safe_pose_1";

const SAMPLE_COLLECTION: PromptCollection = {
  kind: "prompt-ide.collection",
  id: "col_1",
  title: "Rooftop Portrait",
  workflowName: "illustrious_hires.json",
  activeSceneId: "scn_1",
  modelBinding: { checkpoint: "noobai_vpred_10.safetensors" },
  shared: { triggers: [], style: [], character: [], wardrobe: [], negative: [] },
  workflowDefault: { overrides: {}, inputAssets: {} },
  sceneFolders: [],
  scenes: [
    {
      id: "scn_1",
      title: "Sunset Scene",
      sections: [
        {
          id: "sec_pose",
          title: "Action & Pose",
          tokens: [{ id: "tok_1", raw: "1girl", enabled: true }],
        },
      ],
      override: { wardrobeMode: "inherit", wardrobeTokens: [], suppressedTokenIds: [] },
      negative: [],
      workflow: {
        overrides: { "9:image": "pose_ref.png" },
        inputAssets: { "9:image": REF_SHA },
      },
    },
  ],
};

function buildCompileResult(col: PromptCollection): PreviewCompileOutput {
  const sc = col.scenes.find((item) => item.id === col.activeSceneId) ?? col.scenes[0]!;
  return {
    positive: "1girl",
    negative: "",
    displayPositive: "1girl",
    displayNegative: "",
    positiveTokens: [],
    negativeTokens: [],
    effectiveControls: {
      "1:ckpt_name": "noobai_vpred_10.safetensors",
      "9:image": sc.workflow.overrides?.["9:image"] ?? "",
    },
    controlProvenance: { "1:ckpt_name": "collection", "9:image": "scene" },
    diagnostics: [],
  };
}

async function waitForCondition<T>(
  probe: () => T | null | undefined | false,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = probe();
    if (hit) return hit;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  const last = probe();
  if (last) return last;
  throw new Error("Timed out waiting for Studio subview condition");
}

describe("StudioWorkspaceView sub-views, inboundDraft handoff, and safe reference image thumbnails", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let savedCollection: PromptCollection;

  beforeEach(() => {
    savedCollection = structuredClone(SAMPLE_COLLECTION);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    callOpMock.mockImplementation(
      async (name: OperationName, input: unknown): Promise<OperationOutput<OperationName>> => {
        switch (name) {
          case "config.list":
            return [];
          case "presets.list":
            return { presets: [] };
          case "collections.list":
            return {
              collections: [
                {
                  id: savedCollection.id,
                  title: savedCollection.title,
                  workflowName: savedCollection.workflowName,
                  sceneCount: savedCollection.scenes.length,
                  revision: "rev_c1",
                  updatedAt: "2026-12-15T00:00:00Z",
                },
              ],
            };
          case "collections.get":
            return {
              collection: savedCollection,
              revision: "rev_c1",
              createdAt: "2026-12-15T00:00:00Z",
              updatedAt: "2026-12-15T00:00:00Z",
            };
          case "collections.save": {
            savedCollection = (input as OperationInput<"collections.save">).collection;
            return {
              collection: savedCollection,
              revision: "rev_c2",
              createdAt: "2026-12-15T00:00:00Z",
              updatedAt: "2026-12-15T00:01:00Z",
            };
          }
          case "scene.previewCompile":
            return buildCompileResult(
              (input as OperationInput<"scene.previewCompile">).collection ?? savedCollection,
            );
          case "dictionary.lintRules.get":
            return { exemptPatterns: [], rules: [] };
          case "dictionary.lookup":
            return { entries: {} };
          case "dictionary.customTags.list":
            return { items: [] };
          case "proposal.list":
            return [];
          case "workflows.list":
            return {
              workflows: [
                {
                  name: "illustrious_hires.json",
                  controlCount: 2,
                  hasPromptTargets: true,
                },
              ],
            };
          case "workflows.detail":
            return {
              name: "illustrious_hires.json",
              hasPromptTargets: true,
              controls: [
                {
                  key: "1:ckpt_name",
                  bindingKey: "checkpoint",
                  nodeId: "1",
                  nodeTitle: "Checkpoint",
                  inputName: "ckpt_name",
                  group: "models",
                  kind: "enum",
                  choices: ["noobai_vpred_10.safetensors"],
                },
                {
                  key: "9:image",
                  bindingKey: "reference",
                  nodeId: "9",
                  nodeTitle: "Load Reference",
                  inputName: "image",
                  labelEn: "Pose Reference",
                  group: "images",
                  kind: "image",
                },
              ],
            };
          case "assets.list":
            return {
              items: [
                {
                  sha256: REF_SHA,
                  width: 1024,
                  height: 1536,
                  mimeType: "image/png",
                  sizeBytes: 120_000,
                  originKind: "studioInput",
                  blobMissing: false,
                  safety: SAFE_SAFETY,
                  createdAt: "2026-12-15T00:00:00Z",
                  updatedAt: "2026-12-15T00:00:00Z",
                },
              ],
            };
          case "assets.get": {
            const sha = (input as OperationInput<"assets.get">).sha256;
            return {
              summary: {
                sha256: sha,
                width: 1024,
                height: 1536,
                mimeType: "image/png",
                sizeBytes: 120_000,
                originKind: "studioInput",
                blobMissing: false,
                safety: SAFE_SAFETY,
                createdAt: "2026-12-15T00:00:00Z",
                updatedAt: "2026-12-15T00:00:00Z",
              },
              autoTags: [],
              userTags: [],
              effectiveTags: [],
              palettes: [],
              characterColors: [],
              watermarks: [],
              watermarkCandidates: [],
              hasMask: false,
            };
          }
          case "assets.studioMedia.list":
            return {
              items: [
                {
                  folder: "output",
                  relPath: "rooftop_0001.png",
                  name: "rooftop_0001.png",
                  mimeType: "image/png",
                  sizeBytes: 204800,
                  width: 1024,
                  height: 1536,
                  sha256: "sha_gallery_out_1",
                  modifiedAt: "2026-12-15T00:00:00Z",
                  promptMeta: { parameters: "1girl, sunset\nNegative prompt: lowres" },
                },
              ],
            };
          case "assets.studioMedia.metadata":
            return {
              folder: "output",
              relPath: "rooftop_0001.png",
              name: "rooftop_0001.png",
              mimeType: "image/png",
              sizeBytes: 204800,
              width: 1024,
              height: 1536,
              sha256: "sha_gallery_out_1",
              modifiedAt: "2026-12-15T00:00:00Z",
              promptMeta: { parameters: "1girl, sunset\nNegative prompt: lowres" },
            };
          case "assets.studioMedia.models":
            return {
              checkpoints: ["noobai_vpred_10.safetensors"],
              loras: ["heroine_char_v2.safetensors"],
            };
          case "models.list":
            return {
              items: [
                {
                  spec: {
                    id: "lora_heroine",
                    dest: "models/loras",
                    saveAs: "heroine_char_v2.safetensors",
                    source: "local",
                    group: "character",
                    tier: "core",
                    bytes: 157286400,
                    sha256: "sha_lora_1",
                    installed: true,
                    verified: true,
                  },
                  updatedAt: "2026-12-15T00:00:00Z",
                },
              ],
            };
          case "compute.status":
            return {
              activeId: "local",
              instances: [
                {
                  id: "local",
                  kind: "local",
                  name: "Local RTX",
                  baseUrl: "local",
                  online: true,
                  active: true,
                },
              ],
            };
          default:
            throw new Error(`Unexpected op in Studio subviews test: ${name}`);
        }
      },
    );
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    vi.clearAllMocks();
  });

  it("renders unblurred safe reference thumbnails, switches across all 4 sub-views, toggles rail, and consumes inboundDraft", async () => {
    let navRef: WorkspaceNavigationState | null = null;
    function NavProbe() {
      navRef = useWorkspaceNavigation();
      return null;
    }

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <WorkbenchEventSync />
          <I18nProvider locale="en-US">
            <SafetyShieldProvider initialPolicy="blur">
              <WorkspaceNavigationProvider initialTab="studio">
                <NavProbe />
                <StudioWorkspaceView />
              </WorkspaceNavigationProvider>
            </SafetyShieldProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Safe reference image thumbnail in WorkflowImageInputCard is NEVER blurred under blur policy!
    const refThumbCard = await waitForCondition(() => {
      const card = container.querySelector<HTMLElement>(
        ".studio-image-slot__thumb [data-testid='safe-image']",
      );
      return card?.getAttribute("data-safety-shielded") === "false" ? card : null;
    });
    expect(refThumbCard.getAttribute("data-safety-mode")).toBe("none");

    // Picker popover tiles also preserve safe safety without fail-closed blur
    const pickerTrigger = container.querySelector<HTMLButtonElement>(
      "button.studio-picker-trigger",
    );
    expect(pickerTrigger).toBeTruthy();
    await act(async () => {
      pickerTrigger!.click();
    });
    const pickerSafeCard = await waitForCondition(() =>
      document.body.querySelector<HTMLElement>(
        ".studio-asset-picker-tile [data-testid='safe-image']",
      ),
    );
    expect(pickerSafeCard.getAttribute("data-safety-shielded")).toBe("false");

    const railAside = container.querySelector("aside.studio-rail-sidebar");
    expect(railAside?.getAttribute("data-state")).toBe("open");
    await act(async () => {
      navRef!.toggleStudioRail();
    });
    expect(railAside?.getAttribute("data-state")).toBe("closed");
    await act(async () => {
      navRef!.toggleStudioRail();
    });
    expect(railAside?.getAttribute("data-state")).toBe("open");

    const discoverTab = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Tags & dictionary"),
    );
    await act(async () => discoverTab!.click());
    await waitForCondition(() => container.textContent?.includes("Scene description to tags"));

    const galleryTab = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Gallery"),
    );
    await act(async () => galleryTab!.click());
    await waitForCondition(() => container.querySelector("[data-testid='studio-gallery-view']"));
    await waitForCondition(() => container.textContent?.includes("rooftop_0001.png"));

    const tileBtn = await waitForCondition(() =>
      container.querySelector<HTMLButtonElement>("button.studio-gallery-tile"),
    );
    await act(async () => tileBtn.click());
    const analyzeBtn = await waitForCondition(() =>
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Analyze image"),
      ),
    );
    await act(async () => analyzeBtn.click());
    expect(navRef!.inboundVisionSha).toBe("sha_gallery_out_1");
    expect(navRef!.activeTab).toBe("vision");

    const modelsTab = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Models"),
    );
    await act(async () => modelsTab!.click());
    await waitForCondition(() => container.querySelector("[data-testid='studio-models-view']"));
    await waitForCondition(() => container.textContent?.includes("heroine_char_v2"));

    const setCharLoraBtn = await waitForCondition(() =>
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("Set as character LoRA"),
      ),
    );
    await act(async () => setCharLoraBtn.click());

    await act(async () => {
      navRef!.sendDraftToStudio({
        title: "Restored Golden Hour",
        positive: "masterpiece, 1girl, golden hour",
        negative: "blurry",
        workflowName: "illustrious_hires.json",
        overrides: { "3:steps": 36 },
        seedUsed: 777123,
        source: "history",
      });
    });
    const titleInput = await waitForCondition(() => {
      const input = container.querySelector<HTMLInputElement>("input[aria-label='Scene name']");
      return input?.value.includes("Recreated · Restored Golden Hour") ? input : null;
    });
    expect(navRef!.inboundDraft).toBeNull();
    expect(titleInput.value).toContain("Recreated · Restored Golden Hour");
  });
});
