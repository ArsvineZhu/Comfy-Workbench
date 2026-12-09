// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentProposal, StoredCollection } from "@comfy-workbench/protocol";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { createCollection } from "@/studio/document/model";
import { toCollectionSummary } from "./studioDraftHelpers";
import { useStudioState } from "./useStudioState";
import { ProposalDiffBanner } from "@/studio/components/ProposalDiffBanner";
import { TagDiscoveryPanel } from "@/studio/components/TagDiscoveryPanel";

const studioApiMocks = vi.hoisted(() => ({
  listPresets: vi.fn(),
  getPreset: vi.fn(),
  listCollections: vi.fn(),
  getCollection: vi.fn(),
  createCollection: vi.fn(),
  updateCollection: vi.fn(),
  deleteCollection: vi.fn(),
}));

const authMocks = vi.hoisted(() => ({
  listProposals: vi.fn(),
  applyProposal: vi.fn(),
  discardProposal: vi.fn(),
}));

vi.mock("@/studio/api", () => ({
  studioApi: studioApiMocks,
}));

vi.mock("@/api/http", () => ({
  ApiError: class ApiError extends Error {
    status = 409;
    code = "REVISION_MISMATCH";
  },
  formatErrorNotice: (err: unknown) => ({ message: String(err) }),
  workbenchApi: {
    auth: authMocks,
  },
}));

vi.mock("@/hooks/useKeywordSearch", () => ({
  useKeywordSearch: () => [],
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function mount(node: ReactElement) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    container,
    render: async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <I18nProvider locale="en-US">
              <TooltipProvider>{node}</TooltipProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flush();
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("useStudioState.applyServerCollection", () => {
  it("syncs server revision without redundant auto-save and uses bumped revision on undo", async () => {
    const initial = createCollection({ title: "Original Title" });
    const updated = { ...structuredClone(initial), title: "Proposed Title" };
    const storedInitial: StoredCollection = {
      collection: initial,
      revision: "1",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const storedProposed: StoredCollection = {
      collection: updated,
      revision: "2",
      updatedAt: "2026-01-01T00:01:00Z",
    };
    const storedUndone: StoredCollection = {
      collection: initial,
      revision: "3",
      updatedAt: "2026-01-01T00:02:00Z",
    };

    studioApiMocks.listPresets.mockResolvedValue({ items: [] });
    studioApiMocks.listCollections.mockResolvedValue({
      items: [toCollectionSummary(initial, "1", storedInitial.updatedAt)],
    });
    studioApiMocks.getCollection.mockResolvedValue(storedInitial);
    studioApiMocks.updateCollection.mockResolvedValue(storedUndone);

    const latestState: { current: ReturnType<typeof useStudioState> | null } = { current: null };
    const onNotify = vi.fn();

    function Harness() {
      latestState.current = useStudioState(onNotify);
      return null;
    }

    const mounted = mount(<Harness />);
    try {
      await mounted.render();
      expect(latestState.current?.activeCollection?.title).toBe("Original Title");
      expect(latestState.current?.canUndo).toBe(false);

      await act(async () => {
        latestState.current?.applyServerCollection(storedProposed);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 550));
      });

      expect(latestState.current?.activeCollection?.title).toBe("Proposed Title");
      expect(latestState.current?.collections[0]?.revision).toBe("2");
      expect(latestState.current?.dirty).toBe(false);
      expect(latestState.current?.revisionConflict).toBe(false);
      expect(latestState.current?.canUndo).toBe(true);
      expect(studioApiMocks.updateCollection).not.toHaveBeenCalled();

      await act(async () => {
        latestState.current?.undo();
      });
      await flush();

      expect(latestState.current?.activeCollection?.title).toBe("Original Title");
      expect(latestState.current?.canRedo).toBe(true);
      expect(latestState.current?.revisionConflict).toBe(false);
      expect(studioApiMocks.updateCollection).toHaveBeenCalledTimes(1);
      expect(studioApiMocks.updateCollection).toHaveBeenCalledWith(
        initial.id,
        expect.objectContaining({ id: initial.id, title: "Original Title" }),
        "2",
        false,
      );
    } finally {
      await mounted.unmount();
    }
  });
});

describe("ProposalDiffBanner server collection sync", () => {
  it("passes returned StoredCollection to onApplyServerCollection without calling onChangeCollection", async () => {
    const col = createCollection({ title: "Demo" });
    const scene = col.scenes[0]!;
    const proposal: AgentProposal = {
      id: "prop-sync-1",
      tokenId: "tok-1",
      resourceKind: "scene",
      resourceId: scene.id,
      summary: "Add lighting tag",
      status: "pending",
      patch: { op: "patchScene", addTokens: ["golden_hour"] },
      createdAt: "2026-01-01T00:00:00Z",
    };
    const returnedStored: StoredCollection = {
      collection: { ...structuredClone(col), title: "Updated By Server" },
      revision: "2",
      updatedAt: "2026-01-01T00:01:00Z",
    };

    authMocks.listProposals.mockResolvedValue([proposal]);
    authMocks.applyProposal.mockResolvedValue({
      proposal: { ...proposal, status: "applied" },
      collection: returnedStored,
    });

    const onChangeCollection = vi.fn();
    const onApplyServerCollection = vi.fn();
    const onNotify = vi.fn();

    const mounted = mount(
      <ProposalDiffBanner
        collection={col}
        scene={scene}
        onChangeCollection={onChangeCollection}
        onApplyServerCollection={onApplyServerCollection}
        onNotify={onNotify}
      />,
    );
    try {
      await mounted.render();
      const applyBtn = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>("button"))
        .find((b) => b.textContent?.includes("Apply"));
      expect(applyBtn).toBeDefined();

      await act(async () => {
        applyBtn?.click();
      });
      await flush();

      expect(authMocks.applyProposal).toHaveBeenCalledWith("prop-sync-1");
      expect(onApplyServerCollection).toHaveBeenCalledWith(returnedStored);
      expect(onChangeCollection).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("TagDiscoveryPanel LLM connection test errors", () => {
  it("notifies with error tone and detail when testLlmConnection resolves ok=false", async () => {
    const onNotify = vi.fn();
    const onTestLlm = vi.fn().mockResolvedValue({
      ok: false,
      message: "Upstream returned HTTP 502",
      latencyMs: 42,
      model: "gpt-mock",
    });

    const mounted = mount(
      <TagDiscoveryPanel
        llmSettings={{ enabled: true, baseUrl: "http://127.0.0.1:9999/v1", model: "gpt-mock", hasApiKey: false, apiKeyPreview: "" }}
        onSaveLlmSettings={vi.fn()}
        onTestLlm={onTestLlm}
        onSceneToTags={vi.fn()}
        onInsertTags={vi.fn()}
        onApplySceneGroups={vi.fn()}
        onNotify={onNotify}
      />,
    );
    try {
      await mounted.render();
      const disclosureBtn = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>("button"))
        .find((b) => b.textContent?.includes("OpenAI-compatible API settings"));
      expect(disclosureBtn).toBeDefined();
      await act(async () => {
        disclosureBtn?.click();
      });
      await flush();

      const testBtn = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>("button"))
        .find((b) => b.textContent?.includes("Test connection"));
      expect(testBtn).toBeDefined();
      await act(async () => {
        testBtn?.click();
      });
      await flush();

      expect(onTestLlm).toHaveBeenCalledTimes(1);
      expect(onNotify).toHaveBeenCalledWith(
        "Upstream returned HTTP 502 (42ms)",
        "error",
        expect.stringContaining("HTTP 502"),
      );
    } finally {
      await mounted.unmount();
    }
  });
});
