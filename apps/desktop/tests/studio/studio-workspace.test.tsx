import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  OperationInput,
  OperationName,
  OperationOutput,
  PreviewCompileOutput,
  PromptBasePreset,
  PromptCollection,
  TaggedEvent,
} from "@comfy-workbench/protocol";
import { StudioWorkspaceView } from "../../src/domains/studio";
import { I18nProvider } from "../../src/infra/i18n";
import {
  WorkspaceNavigationProvider,
  useWorkspaceNavigation,
  type WorkspaceNavigationState,
} from "../../src/infra/navigation";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
Element.prototype.scrollIntoView ??= () => {};

const listeners = new Set<(ev: TaggedEvent) => void>();
const callOpMock = vi.fn();

vi.mock("../../src/infra/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/infra/ipc")>();
  return {
    ...actual,
    callOp: <N extends OperationName>(name: N, input: OperationInput<N>) => callOpMock(name, input),
    subscribeEvents: (fn: (ev: TaggedEvent) => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
});

const BASE_PRESET: PromptBasePreset = {
  kind: "prompt-ide.preset",
  id: "prs_1",
  title: "NoobAI V-Pred Base",
  styleTokens: [{ id: "tok_preset_quality", raw: "masterpiece", enabled: true }],
  negativeTokens: [{ id: "tok_preset_neg", raw: "lowres", enabled: true }],
};

const SAMPLE_COLLECTION: PromptCollection = {
  kind: "prompt-ide.collection",
  id: "col_1",
  title: "Rooftop Portrait",
  basePresetId: "prs_1",
  workflowName: "illustrious_hires.json",
  activeSceneId: "scn_1",
  modelBinding: { checkpoint: "noobai_vpred_10.safetensors" },
  shared: {
    triggers: [{ id: "tok_shared_char", raw: "1girl", enabled: true }],
    style: [],
    character: [{ id: "tok_shared_eyes", raw: "blue eyes", enabled: true }],
    wardrobe: [{ id: "tok_shared_outfit", raw: "white shirt", enabled: true }],
    negative: [],
  },
  workflowDefault: { overrides: { "3:steps": 24 }, inputAssets: {} },
  sceneFolders: [],
  scenes: [
    {
      id: "scn_1",
      title: "Sunset Scene",
      sections: [
        {
          id: "sec_pose",
          title: "Action & Pose",
          tokens: [
            { id: "tok_scene_typo", raw: "pleeted skirt", enabled: true },
            { id: "tok_scene_custom", raw: "custom_trigger_x", enabled: true },
          ],
        },
      ],
      override: { wardrobeMode: "inherit", wardrobeTokens: [], suppressedTokenIds: [] },
      negative: [],
      workflow: { overrides: {}, inputAssets: {} },
    },
  ],
};

function buildCompileResult(col: PromptCollection): PreviewCompileOutput {
  const sc = col.scenes.find((item) => item.id === col.activeSceneId) ?? col.scenes[0]!;
  const suppressed = new Set(sc.override.suppressedTokenIds);
  const typoTok = sc.sections[0]?.tokens[0] ?? {
    id: "tok_fallback_1",
    raw: "1girl",
    enabled: true,
  };
  const customTok = sc.sections[0]?.tokens[1] ?? {
    id: "tok_fallback_2",
    raw: "custom_trigger_x",
    enabled: true,
  };
  const stepsVal =
    sc.workflow.overrides?.["3:steps"] ?? col.workflowDefault.overrides?.["3:steps"] ?? 24;
  const stepsProv = sc.workflow.overrides?.["3:steps"] !== undefined ? "scene" : "collection";
  return {
    positive: `masterpiece, 1girl, ${typoTok.raw}, ${customTok.raw}`,
    negative: "lowres",
    displayPositive: `masterpiece, 1girl, ${typoTok.raw}, ${customTok.raw}`,
    displayNegative: "lowres",
    positiveTokens: [
      {
        token: BASE_PRESET.styleTokens[0]!,
        layer: "preset",
        polarity: "positive",
        sourceLabel: BASE_PRESET.title,
        suppressed: suppressed.has("tok_preset_quality"),
      },
      {
        token: col.shared.character[0]!,
        layer: "shared",
        polarity: "positive",
        sourceLabel: "character",
        suppressed: suppressed.has("tok_shared_eyes"),
      },
      {
        token: typoTok,
        layer: "scene",
        polarity: "positive",
        sourceLabel: "Action & Pose",
        suppressed: false,
      },
      {
        token: customTok,
        layer: "scene",
        polarity: "positive",
        sourceLabel: "Action & Pose",
        suppressed: false,
      },
    ],
    negativeTokens: [
      {
        token: BASE_PRESET.negativeTokens[0]!,
        layer: "preset",
        polarity: "negative",
        sourceLabel: BASE_PRESET.title,
        suppressed: false,
      },
    ],
    effectiveControls: {
      "1:ckpt_name": "noobai_vpred_10.safetensors",
      "3:steps": stepsVal,
    },
    controlProvenance: { "1:ckpt_name": "collection", "3:steps": stepsProv },
    diagnostics: [
      {
        id: "diag_conflict",
        kind: "conflict",
        severity: "warning",
        code: "MUTUALLY_EXCLUSIVE",
        tags: ["blue eyes", "red eyes"],
        tokenIds: ["tok_shared_eyes"],
      },
      {
        id: "diag_typo",
        kind: "unknownTag",
        severity: "warning",
        code: "UNKNOWN_TAG",
        tags: [typoTok.raw],
        tokenIds: [typoTok.id],
        suggestions: ["pleated skirt"],
      },
      {
        id: "diag_unknown",
        kind: "unknownTag",
        severity: "info",
        code: "UNKNOWN_TAG",
        tags: ["custom_trigger_x"],
        tokenIds: [customTok.id],
      },
    ],
  };
}

async function flushAsync(ms = 0): Promise<void> {
  await act(async () => {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    else await Promise.resolve();
  });
}

describe("StudioWorkspaceView behavioral integration", () => {
  let container: HTMLDivElement;
  let root: Root;
  let savedCollection: PromptCollection;

  beforeEach(() => {
    listeners.clear();
    savedCollection = structuredClone(SAMPLE_COLLECTION);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    callOpMock.mockImplementation(
      async (name: OperationName, input: unknown): Promise<OperationOutput<OperationName>> => {
        switch (name) {
          case "presets.list":
            return {
              presets: [
                {
                  preset: BASE_PRESET,
                  revision: "rev_p1",
                  updatedAt: "2026-12-14T00:00:00Z",
                },
              ],
            };
          case "collections.list":
            return {
              collections: [
                {
                  id: savedCollection.id,
                  title: savedCollection.title,
                  workflowName: savedCollection.workflowName,
                  sceneCount: savedCollection.scenes.length,
                  revision: "rev_c1",
                  updatedAt: "2026-12-14T00:00:00Z",
                },
              ],
            };
          case "collections.get":
            return {
              collection: savedCollection,
              revision: "rev_c1",
              createdAt: "2026-12-14T00:00:00Z",
              updatedAt: "2026-12-14T00:00:00Z",
            };
          case "collections.save": {
            savedCollection = (input as OperationInput<"collections.save">).collection;
            return {
              collection: savedCollection,
              revision: "rev_c2",
              createdAt: "2026-12-14T00:00:00Z",
              updatedAt: "2026-12-14T00:01:00Z",
            };
          }
          case "scene.previewCompile":
            return buildCompileResult(
              (input as OperationInput<"scene.previewCompile">).collection ?? savedCollection,
            );
          case "dictionary.lintRules.get":
            return { exemptPatterns: [], rules: [] };
          case "dictionary.lookup":
            return {
              entries: {
                blue_eyes: { tag: "blue_eyes", category: 0, count: 50000, zh: "蓝瞳" },
              },
            };
          case "dictionary.customTags.list":
            return { items: [] };
          case "dictionary.whitelistTag":
            return {
              tag: "custom_trigger_x",
              category: 0,
              whitelisted: true,
              updatedAt: "2026-12-14T00:01:00Z",
            };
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
                  key: "3:steps",
                  bindingKey: "steps",
                  nodeId: "3",
                  nodeTitle: "KSampler",
                  inputName: "steps",
                  label: "KSampler Steps",
                  labelEn: "KSampler",
                  group: "sampling",
                  kind: "int",
                  default: 20,
                  min: 1,
                  max: 60,
                  step: 1,
                },
                {
                  key: "3:seed",
                  bindingKey: "seed",
                  nodeId: "3",
                  nodeTitle: "Seed",
                  inputName: "seed",
                  label: "随机种子",
                  labelEn: "Seed",
                  group: "sampling",
                  kind: "int",
                  default: 1234567890123,
                },
                {
                  key: "3:denoise",
                  bindingKey: "denoise",
                  nodeId: "3",
                  nodeTitle: "Advanced Denoise",
                  inputName: "denoise",
                  label: "高级重绘幅度",
                  labelEn: "Advanced Denoise",
                  group: "sampling",
                  kind: "float",
                  default: 0.75,
                  min: 0,
                  max: 1,
                  step: 0.05,
                  advanced: true,
                },
              ],
            };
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
                  modifiedAt: "2026-12-14T00:00:00Z",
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
              modifiedAt: "2026-12-14T00:00:00Z",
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
                  updatedAt: "2026-12-14T00:00:00Z",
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
          case "runs.submit":
            return {
              submissionId: "run_sub_1",
              title: "Sunset Scene",
              state: "running",
              instanceName: "Local RTX",
              instanceKind: "local",
              workflowId: "illustrious_hires.json",
              positive: "masterpiece",
              negative: "lowres",
              params: {},
              createdAt: "2026-12-14T00:02:00Z",
              updatedAt: "2026-12-14T00:02:00Z",
              outputs: [],
            };
          case "runs.get":
            return {
              submissionId: "run_sub_1",
              title: "Sunset Scene",
              state: "failed",
              instanceName: "Local RTX",
              instanceKind: "local",
              workflowId: "illustrious_hires.json",
              positive: "masterpiece",
              negative: "lowres",
              params: {},
              createdAt: "2026-12-14T00:02:00Z",
              updatedAt: "2026-12-14T00:02:05Z",
              outputs: [],
            };
          default:
            throw new Error(`Unexpected op in Studio test: ${name}`);
        }
      },
    );
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
  });

  it("renders Go previewCompile provenance, applies lint quick-fixes, switches wardrobe mode, and binds workflow controls", async () => {
    await act(async () => {
      root.render(
        <I18nProvider locale="en-US">
          <StudioWorkspaceView />
        </I18nProvider>,
      );
    });
    await flushAsync(20);

    const inheritedToggle = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("Inherited tags"));
    expect(inheritedToggle).toBeTruthy();
    await act(async () => inheritedToggle!.click());
    expect(container.textContent).toContain("masterpiece");
    expect(container.textContent).toContain("蓝瞳");

    const diagBtn = container.querySelector<HTMLButtonElement>(
      "button[data-diagnostics-count='3']",
    );
    expect(diagBtn).toBeTruthy();
    await act(async () => diagBtn!.click());
    await flushAsync(10);

    const suggestBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Replace with pleated skirt"),
    );
    expect(suggestBtn).toBeTruthy();
    await act(async () => suggestBtn!.click());
    await flushAsync(110);

    const compileCalls = callOpMock.mock.calls.filter(([op]) => op === "scene.previewCompile");
    const latestCompileArg = compileCalls[
      compileCalls.length - 1
    ]?.[1] as OperationInput<"scene.previewCompile">;
    expect(latestCompileArg.scene?.sections[0]?.tokens[0]?.raw).toBe("pleated skirt");

    const allowlistBtns = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>("button"),
    ).filter((b) => b.textContent?.includes("Add to allowlist"));
    expect(allowlistBtns.length).toBeGreaterThan(0);
    await act(async () => allowlistBtns[allowlistBtns.length - 1]!.click());
    await flushAsync(20);
    expect(callOpMock).toHaveBeenCalledWith("dictionary.whitelistTag", {
      tag: "custom_trigger_x",
    });

    const muteBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.getAttribute("aria-label")?.includes("Mute this inherited tag"),
    );
    expect(muteBtn).toBeTruthy();
    await act(async () => muteBtn!.click());
    await flushAsync(110);

    const replaceWardrobeBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("Replace for scene"));
    expect(replaceWardrobeBtn).toBeTruthy();
    await act(async () => replaceWardrobeBtn!.click());
    await flushAsync(110);

    const afterWardrobeCalls = callOpMock.mock.calls.filter(
      ([op]) => op === "scene.previewCompile",
    );
    const wardrobeReq = afterWardrobeCalls[
      afterWardrobeCalls.length - 1
    ]?.[1] as OperationInput<"scene.previewCompile">;
    expect(wardrobeReq.scene?.override.wardrobeMode).toBe("replace");
    expect(wardrobeReq.scene?.override.suppressedTokenIds).toContain("tok_shared_eyes");

    expect(
      container.querySelector(".studio-subview-bar button[aria-label='Toggle Sidebar']"),
    ).toBeNull();
    expect(container.textContent).not.toContain("· steps");
    expect(container.querySelector("[data-control-key='3:denoise']")).toBeNull();

    const seedInput = container.querySelector<HTMLInputElement>(
      "input[type='number'][aria-label='Seed']",
    );
    expect(seedInput).toBeTruthy();
    expect(seedInput?.className).not.toContain("w-24");

    const advToggle = container.querySelector<HTMLInputElement>(
      "input[role='switch'][aria-label='Advanced']",
    );
    expect(advToggle).toBeTruthy();
    await act(async () => advToggle!.click());
    expect(container.querySelector("[data-control-key='3:denoise']")).toBeTruthy();

    const stepsInput = container.querySelector<HTMLInputElement>(
      "input[type='number'][aria-label='KSampler']",
    );
    expect(stepsInput?.value).toBe("24");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(stepsInput, "32");
      stepsInput!.dispatchEvent(new Event("input", { bubbles: true }));
      stepsInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flushAsync(110);

    const afterStepsCalls = callOpMock.mock.calls.filter(([op]) => op === "scene.previewCompile");
    const stepsReq = afterStepsCalls[
      afterStepsCalls.length - 1
    ]?.[1] as OperationInput<"scene.previewCompile">;
    expect(stepsReq.scene?.workflow.overrides?.["3:steps"]).toBe(32);
  });

  it("submits single run and streams ephemeral preview: and blob previewSha plus nodeError banner", async () => {
    await act(async () => {
      root.render(
        <I18nProvider locale="en-US">
          <StudioWorkspaceView />
        </I18nProvider>,
      );
    });
    await flushAsync(25);

    const genBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("Generate"),
    );
    expect(genBtn).toBeTruthy();
    await act(async () => genBtn!.click());
    await flushAsync(15);
    expect(callOpMock).toHaveBeenCalledWith(
      "runs.submit",
      expect.objectContaining({
        workflowName: "illustrious_hires.json",
        collectionId: "col_1",
        sceneId: "scn_1",
      }),
    );

    await act(async () => {
      for (const fn of listeners) {
        fn({
          seq: 1,
          at: "2026-12-14T00:02:01Z",
          traceId: "tr_ev_ephem",
          sensitivity: "public",
          domains: ["jobs", "runs"],
          event: {
            kind: "jobUpdated",
            job: {
              id: "job_1",
              kind: "generation.run",
              domain: "localGpu",
              label: "Sunset Scene",
              status: "running",
              callerId: "desktop",
              traceId: "tr_1",
              createdAt: "2026-12-14T00:02:00Z",
              updatedAt: "2026-12-14T00:02:01Z",
              resource: { kind: "run", id: "run_sub_1" },
              progress: {
                kind: "determinate",
                phase: "sampling",
                step: 6,
                total: 24,
                previewSha: "preview:ephem_frame_6",
              },
            },
          },
        });
      }
    });
    const ephemImg = container.querySelector<HTMLImageElement>("img.studio-stage__image");
    expect(ephemImg?.getAttribute("src")).toBe("/_wb/media/preview/ephem_frame_6");

    await act(async () => {
      for (const fn of listeners) {
        fn({
          seq: 2,
          at: "2026-12-14T00:02:02Z",
          traceId: "tr_ev",
          sensitivity: "public",
          domains: ["jobs", "runs"],
          event: {
            kind: "jobUpdated",
            job: {
              id: "job_1",
              kind: "generation.run",
              domain: "localGpu",
              label: "Sunset Scene",
              status: "running",
              callerId: "desktop",
              traceId: "tr_1",
              createdAt: "2026-12-14T00:02:00Z",
              updatedAt: "2026-12-14T00:02:02Z",
              resource: { kind: "run", id: "run_sub_1" },
              progress: {
                kind: "determinate",
                phase: "sampling",
                step: 12,
                total: 24,
                previewSha: "sha_preview_step12",
              },
            },
          },
        });
      }
    });
    const liveImg = container.querySelector<HTMLImageElement>("img.studio-stage__image");
    expect(liveImg?.getAttribute("src")).toBe("/_wb/media/blob/sha_preview_step12");

    await act(async () => {
      for (const fn of listeners) {
        fn({
          seq: 3,
          at: "2026-12-14T00:02:04Z",
          traceId: "tr_ev",
          sensitivity: "public",
          domains: ["jobs", "runs"],
          event: {
            kind: "jobUpdated",
            job: {
              id: "job_1",
              kind: "generation.run",
              domain: "localGpu",
              label: "Sunset Scene",
              status: "failed",
              callerId: "desktop",
              traceId: "tr_1",
              createdAt: "2026-12-14T00:02:00Z",
              updatedAt: "2026-12-14T00:02:04Z",
              resource: { kind: "run", id: "run_sub_1" },
              error: {
                code: "INTERNAL_ERROR",
                message: "KSampler failed",
                retryable: false,
                traceId: "tr_node_7",
                params: {
                  nodeError: {
                    nodeId: "7",
                    nodeType: "KSampler",
                    exceptionType: "OutOfMemoryError",
                    exceptionMessage: "CUDA out of memory while sampling",
                  },
                },
              },
            },
          },
        });
      }
    });
    await flushAsync(15);
    const errBanner = container.querySelector("[data-testid='studio-node-error-banner']");
    expect(errBanner?.textContent).toContain("OutOfMemoryError");
    expect(errBanner?.textContent).toContain("Node #7 (KSampler)");
    expect(errBanner?.textContent).toContain("CUDA out of memory while sampling");
  });

  it("switches across all 4 sub-views, toggles CollectionRail via studioRailToggleTick, and consumes inboundDraft", async () => {
    let navRef: WorkspaceNavigationState | null = null;
    function NavProbe() {
      navRef = useWorkspaceNavigation();
      return null;
    }

    await act(async () => {
      root.render(
        <I18nProvider locale="en-US">
          <WorkspaceNavigationProvider initialTab="studio">
            <NavProbe />
            <StudioWorkspaceView />
          </WorkspaceNavigationProvider>
        </I18nProvider>,
      );
    });
    await flushAsync(30);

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
    expect(discoverTab).toBeTruthy();
    await act(async () => discoverTab!.click());
    await flushAsync(35);
    expect(container.textContent).toContain("Scene description to tags");

    const galleryTab = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Gallery"),
    );
    expect(galleryTab).toBeTruthy();
    await act(async () => galleryTab!.click());
    await flushAsync(35);
    expect(container.querySelector("[data-testid='studio-gallery-view']")).toBeTruthy();
    expect(container.textContent).toContain("rooftop_0001.png");

    const tileBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.studio-gallery-tile"),
    )[0];
    expect(tileBtn).toBeTruthy();
    await act(async () => tileBtn!.click());
    await flushAsync(20);

    const analyzeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Analyze image"),
    );
    expect(analyzeBtn).toBeTruthy();
    await act(async () => analyzeBtn!.click());
    expect(navRef!.inboundVisionSha).toBe("sha_gallery_out_1");
    expect(navRef!.activeTab).toBe("vision");

    const modelsTab = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Models"),
    );
    expect(modelsTab).toBeTruthy();
    await act(async () => modelsTab!.click());
    await flushAsync(35);
    expect(container.querySelector("[data-testid='studio-models-view']")).toBeTruthy();
    expect(container.textContent).toContain("heroine_char_v2");

    const setCharLoraBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Set as character LoRA"),
    );
    expect(setCharLoraBtn).toBeTruthy();
    await act(async () => setCharLoraBtn!.click());
    await flushAsync(20);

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
    await flushAsync(40);

    expect(navRef!.inboundDraft).toBeNull();
    const titleInput = container.querySelector<HTMLInputElement>("input[aria-label='Scene name']");
    expect(titleInput?.value).toContain("Recreated · Restored Golden Hour");
  });
});
