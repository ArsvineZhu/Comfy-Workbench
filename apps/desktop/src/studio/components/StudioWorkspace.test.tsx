// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";

const reloadSpy = vi.fn(async () => undefined);
const createCollectionSpy = vi.fn(async () => undefined);

vi.mock("@/studio/hooks/useStudioState", () => ({
  useStudioState: () => ({
    collections: [],
    presetSummaries: [],
    presetsById: new Map(),
    activeCollection: null,
    activeScene: null,
    compiled: null,
    loading: false,
    saving: false,
    dirty: false,
    canUndo: false,
    canRedo: false,
    reload: reloadSpy,
    selectCollection: vi.fn(),
    createNewCollection: createCollectionSpy,
    createCustomCollection: vi.fn(),
    duplicateCollection: vi.fn(),
    removeCollection: vi.fn(),
    updateCollection: vi.fn(),
    importInboundScene: vi.fn(),
    restoreRunAsScene: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    updateSceneById: vi.fn(),
    updateActiveScene: vi.fn(),
    addScene: vi.fn(),
    duplicateScene: vi.fn(),
    deleteScene: vi.fn(),
    savePresetItem: vi.fn(),
    removePreset: vi.fn(),
    exportBundle: vi.fn(),
    importBundle: vi.fn(),
  }),
}));

vi.mock("@/studio/hooks/useWorkflowRunner", () => ({
  useWorkflowRunner: () => ({
    workflows: [],
    selectedWorkflow: "",
    setSelectedWorkflow: vi.fn(),
    controls: [],
    values: {},
    inputAssets: {},
    provenanceByKey: {},
    patchValues: vi.fn(),
    patchImageInput: vi.fn(),
    setBindingValue: vi.fn(),
    resetControl: vi.fn(),
    promoteControlToCollection: vi.fn(),
    getControlsForWorkflow: vi.fn(async () => []),
    randomSeed: true,
    setRandomSeed: vi.fn(),
    batchSize: 1,
    setBatchSize: vi.fn(),
    submitting: false,
    running: false,
    sseConnected: false,
    progress: null,
    livePreviewUrl: null,
    completedImages: [],
    lastRunTrace: null,
    runPrompt: vi.fn(),
    interrupt: vi.fn(),
  }),
}));

vi.mock("@/studio/hooks/usePromptIntelligence", () => ({
  usePromptIntelligence: () => ({
    translations: new Map(),
    diagnostics: [],
    lintRules: null,
    llmSettings: null,
    whitelistTag: vi.fn(),
    saveLintRules: vi.fn(),
    saveLlmSettings: vi.fn(),
    testLlmConnection: vi.fn(),
    sceneToTags: vi.fn(),
  }),
}));

vi.mock("./NativeModelLibrary", () => ({
  NativeModelLibrary: () => <div data-testid="mock-model-library">MODEL_LIBRARY</div>,
}));

vi.mock("./PreviewStage", () => ({
  PreviewStage: () => <div data-testid="mock-preview-stage" />,
}));

import { StudioWorkspace } from "./StudioWorkspace";

describe("StudioWorkspace subView rendering", () => {
  it("renders a retry card instead of falling through to NativeModelLibrary when compose has no activeCollection", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    reloadSpy.mockClear();

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN">
            <StudioWorkspace
              railToggleTick={0}
              activeInstanceUrl="http://127.0.0.1:8188"
              inboundDraft={null}
              onConsumeInboundDraft={() => undefined}
              onNotify={() => undefined}
            />
          </I18nProvider>,
        );
      });

      expect(host.querySelector('[data-testid="mock-model-library"]')).toBeNull();
      expect(host.textContent).toContain("加载合集或工作区失败");

      const retryBtn = Array.from(host.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("重试加载"),
      );
      expect(retryBtn).toBeDefined();

      await act(async () => {
        retryBtn?.click();
      });
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
