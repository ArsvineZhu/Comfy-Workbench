// @vitest-environment jsdom
import { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import type { PromptCollection } from "@/studio/contracts/document";
import { compileCollectionScene } from "@/studio/document/compile";
import { createCollection, createToken } from "@/studio/document/model";

const reloadSpy = vi.fn(async () => undefined);
const createCollectionSpy = vi.fn(async () => undefined);
let fixture: PromptCollection | null = null;

vi.mock("@/studio/hooks/useStudioState", () => ({
  useStudioState: () => ({
    collections: fixture ? [{ id: fixture.id, title: fixture.title, sceneCount: 1 }] : [],
    presetSummaries: [],
    activeCollection: fixture,
    activeScene: fixture?.scenes[0] ?? null,
    compiled: fixture ? compileCollectionScene(fixture, null, fixture.scenes[0]) : null,
    loading: false,
    loadingPreset: false,
    loadingCollection: false,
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
    const client = createWorkbenchQueryClient();
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}><I18nProvider locale="zh-CN">
            <StudioWorkspace
              onSendToVision={async () => true}
              sendingToVision={false}
              railToggleTick={0}
              activeInstanceUrl="http://127.0.0.1:8188"
              inboundDraft={null}
              onConsumeInboundDraft={() => undefined}
              onNotify={() => undefined}
            />
          </I18nProvider></QueryClientProvider>,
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
      client.clear();
    }
  });

  it("keeps collection settings in the rail and compiled output on the scene footer", async () => {
    fixture = createCollection({ title: "Sample collection" });
    fixture.shared.style.push(createToken("soft lighting"));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(callback, 0));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const client = createWorkbenchQueryClient();
    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}><TooltipProvider>
          <StudioWorkspace onSendToVision={async () => true} sendingToVision={false} railToggleTick={0} inboundDraft={null} onConsumeInboundDraft={() => undefined}
            onNotify={() => undefined} />
        </TooltipProvider></QueryClientProvider>,
      ));
      expect(host.querySelector("#collection-settings-title")).toBeNull();
      expect(host.textContent).not.toContain("诊断与冲突检查");
      expect(host.querySelector("footer")?.textContent).toContain("编译输出");
      expect(host.textContent).toContain("场景布置");

      const settings = host.querySelector<HTMLButtonElement>('button[aria-label="合集设置"]');
      expect(settings).not.toBeNull();
      await act(async () => settings?.click());
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog?.querySelector<HTMLInputElement>("#collection-settings-title")?.value).toBe("Sample collection");
      expect(dialog?.textContent).toContain("角色特征");

      await act(async () => root.render(
        <QueryClientProvider client={client}><I18nProvider locale="en-US">
          <TooltipProvider>
            <StudioWorkspace onSendToVision={async () => true} sendingToVision={false} railToggleTick={0} inboundDraft={null} onConsumeInboundDraft={() => undefined}
              onNotify={() => undefined} />
          </TooltipProvider>
        </I18nProvider></QueryClientProvider>,
      ));
      expect(host.textContent).toContain("Collections & Scenes");
      expect(host.textContent).toContain("Prompt editor");
      expect(host.textContent).toContain("Inherited tags from preset and collection");
      expect(host.textContent).toContain("Sample collection");
      expect(host.querySelector("footer")?.textContent).toContain("Compiled output");

      const subview = (label: string) => Array.from(host.querySelectorAll("button"))
        .find((button) => button.textContent?.trim() === label);
      const models = subview("Models");
      expect(models).toBeDefined();
      await act(async () => models?.click());
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(host.querySelector('[data-testid="mock-model-library"]')).not.toBeNull();

      const compose = subview("Prompt editor");
      expect(compose).toBeDefined();
      await act(async () => compose?.click());
      expect(host.querySelector('[data-testid="mock-model-library"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      client.clear();
      fixture = null;
      vi.unstubAllGlobals();
    }
  });
});
