// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkbenchHttpError } from "@comfy-workbench/client";
import type { AgentProposal, StoredCollection } from "@comfy-workbench/protocol";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { createCollection } from "@/studio/document/model";
import { toCollectionSummary } from "./studioDraftHelpers";
import { useStudioState } from "./useStudioState";
import { ProposalDiffBanner } from "@/studio/components/ProposalDiffBanner";
import { TagDiscoveryPanel } from "@/studio/components/TagDiscoveryPanel";

const workflowMocks = vi.hoisted(() => ({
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

const sseMocks = vi.hoisted(() => {
  const listeners = new Set<{
    onCollectionUpdated?: (ev: { collectionId: string; revision: string }) => void;
  }>();
  return {
    subscribeStudioEvents: vi.fn((sub: { onCollectionUpdated?: (ev: { collectionId: string; revision: string }) => void }) => {
      listeners.add(sub);
      return () => {
        listeners.delete(sub);
      };
    }),
    emitCollectionUpdated(collectionId: string, revision: string) {
      for (const l of listeners) {
        l.onCollectionUpdated?.({ collectionId, revision });
      }
    },
  };
});

vi.mock("@/studio/api", () => ({
  updateCollectionWithKeepalive: workflowMocks.updateCollection,
}));

vi.mock("@/api/studioEvents", () => ({
  subscribeStudioEvents: sseMocks.subscribeStudioEvents,
}));

vi.mock("@/api/http", async () => {
  const { WorkbenchHttpError: HttpErr } = await import("@comfy-workbench/client");
  return {
    WorkbenchHttpError: HttpErr,
    formatErrorNotice: (err: unknown) => ({ message: String(err) }),
    workbenchApi: {
      auth: authMocks,
      workflows: workflowMocks,
    },
  };
});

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

    workflowMocks.listPresets.mockResolvedValue([]);
    workflowMocks.listCollections.mockResolvedValue([
      toCollectionSummary(initial, "1", storedInitial.updatedAt),
    ]);
    workflowMocks.getCollection.mockResolvedValue(storedInitial);
    workflowMocks.updateCollection.mockResolvedValue(storedUndone);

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
      expect(workflowMocks.updateCollection).not.toHaveBeenCalled();

      await act(async () => {
        latestState.current?.undo();
      });
      await flush();

      expect(latestState.current?.activeCollection?.title).toBe("Original Title");
      expect(latestState.current?.canRedo).toBe(true);
      expect(latestState.current?.revisionConflict).toBe(false);
      expect(workflowMocks.updateCollection).toHaveBeenCalledTimes(1);
      expect(workflowMocks.updateCollection).toHaveBeenCalledWith(
        initial.id,
        expect.objectContaining({ id: initial.id, title: "Original Title" }),
        "2",
        false,
      );
    } finally {
      await mounted.unmount();
    }
  });

  it("detects 409 WorkbenchHttpError conflicts and reloads clean collections on SSE collection_updated", async () => {
    const initial = createCollection({ title: "Original Title" });
    const remoteUpdated = { ...structuredClone(initial), title: "Agent Updated Title" };
    const storedInitial: StoredCollection = {
      collection: initial,
      revision: "1",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const storedRemote: StoredCollection = {
      collection: remoteUpdated,
      revision: "2",
      updatedAt: "2026-01-01T00:01:00Z",
    };

    workflowMocks.listPresets.mockResolvedValue([]);
    workflowMocks.listCollections
      .mockResolvedValueOnce([toCollectionSummary(initial, "1", storedInitial.updatedAt)])
      .mockResolvedValue([toCollectionSummary(remoteUpdated, "2", storedRemote.updatedAt)]);
    workflowMocks.getCollection
      .mockResolvedValueOnce(storedInitial)
      .mockResolvedValue(storedRemote);
    workflowMocks.updateCollection.mockRejectedValueOnce(
      new WorkbenchHttpError("Revision conflict", { code: "CONFLICT", status: 409, retryable: false }),
    );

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

      await act(async () => {
        sseMocks.emitCollectionUpdated(initial.id, "2");
      });
      await flush();
      expect(latestState.current?.activeCollection?.title).toBe("Agent Updated Title");

      await act(async () => {
        latestState.current?.updateCollection((cur) => ({ ...cur, title: "Local Edit" }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 550));
      });
      await flush();
      expect(latestState.current?.revisionConflict).toBe(true);
    } finally {
      await mounted.unmount();
    }
  });

  it("ignores own in-flight save SSE event and preserves undo across SSE + applyServerCollection race", async () => {
    const initial = createCollection({ title: "Original Title" });
    const edited = { ...structuredClone(initial), title: "Edited Title" };
    const proposed = { ...structuredClone(edited), title: "Proposed Title" };
    const storedInitial: StoredCollection = { collection: initial, revision: "1", updatedAt: "2026-01-01T00:00:00Z" };
    const storedEdited: StoredCollection = { collection: edited, revision: "2", updatedAt: "2026-01-01T00:01:00Z" };
    const storedProposed: StoredCollection = { collection: proposed, revision: "3", updatedAt: "2026-01-01T00:02:00Z" };

    let resolveSave!: (value: StoredCollection) => void;
    workflowMocks.listPresets.mockResolvedValue([]);
    workflowMocks.listCollections.mockResolvedValue([toCollectionSummary(initial, "1", storedInitial.updatedAt)]);
    workflowMocks.getCollection.mockResolvedValueOnce(storedInitial).mockResolvedValue(storedProposed);
    workflowMocks.updateCollection.mockImplementationOnce(
      () => new Promise<StoredCollection>((resolve) => { resolveSave = resolve; }),
    );

    const latestState: { current: ReturnType<typeof useStudioState> | null } = { current: null };
    const onNotify = vi.fn();
    function Harness() {
      latestState.current = useStudioState(onNotify);
      return null;
    }

    const mounted = mount(<Harness />);
    try {
      await mounted.render();

      // 1. Trigger local edit -> debounced save starts -> SSE for our own rev "2" arrives BEFORE PUT resolves
      await act(async () => {
        latestState.current?.updateCollection((cur) => ({ ...cur, title: "Edited Title" }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 520));
      });
      expect(workflowMocks.updateCollection).toHaveBeenCalledTimes(1);

      await act(async () => {
        sseMocks.emitCollectionUpdated(initial.id, "2");
      });
      await flush();
      expect(latestState.current?.revisionConflict).toBe(false);
      expect(onNotify).not.toHaveBeenCalled();

      await act(async () => {
        resolveSave(storedEdited);
      });
      await flush();
      expect(latestState.current?.revisionConflict).toBe(false);
      expect(onNotify).not.toHaveBeenCalled();

      // 2. Proposal apply: SSE for rev "3" arrives AND loads BEFORE applyServerCollection(rev "3") runs
      await act(async () => {
        sseMocks.emitCollectionUpdated(initial.id, "3");
      });
      await flush();
      await act(async () => {
        latestState.current?.applyServerCollection(storedProposed);
      });
      await flush();

      expect(latestState.current?.activeCollection?.title).toBe("Proposed Title");
      expect(latestState.current?.canUndo).toBe(true);

      // Single undo must restore "Edited Title" (no wiped stack, no duplicate history entry)
      workflowMocks.updateCollection.mockResolvedValueOnce({ ...storedEdited, revision: "4" });
      await act(async () => {
        latestState.current?.undo();
      });
      await flush();
      expect(latestState.current?.activeCollection?.title).toBe("Edited Title");
    } finally {
      await mounted.unmount();
    }
  });
});

describe("ProposalDiffBanner server collection sync", () => {
  it("passes returned StoredCollection to onApplyServerCollection", async () => {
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

    const onApplyServerCollection = vi.fn();
    const onNotify = vi.fn();

    const mounted = mount(
      <ProposalDiffBanner
        collection={col}
        scene={scene}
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
