// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorkbenchHttpError } from "@comfy-workbench/client";
import type { StoredCollection } from "@comfy-workbench/protocol";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { createCollection } from "@/studio/document/model";
import { toCollectionSummary } from "@/studio/hooks/studioDraftHelpers";
import { useStudioState } from "@/studio/hooks/useStudioState";

const workflowMocks = vi.hoisted(() => ({
  listPresets: vi.fn(),
  getPreset: vi.fn(),
  listCollections: vi.fn(),
  getCollection: vi.fn(),
  createCollection: vi.fn(),
  updateCollection: vi.fn(),
  deleteCollection: vi.fn(),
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

vi.mock("@/api/studioEvents", () => ({
  subscribeStudioEvents: sseMocks.subscribeStudioEvents,
}));

vi.mock("@/api/http", async () => {
  const { WorkbenchHttpError: HttpErr } = await import("@comfy-workbench/client");
  return {
    WorkbenchHttpError: HttpErr,
    formatErrorNotice: (err: unknown) => ({ message: String(err) }),
    workbenchApi: {
      workflows: workflowMocks,
    },
  };
});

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
        { expectedRevision: "2", keepalive: false },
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
