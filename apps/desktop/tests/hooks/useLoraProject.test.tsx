// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { useLoraProject } from "@/hooks/useLoraProject";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { importAsset, batchUpsertItems, listProjects, getProject } = vi.hoisted(() => ({
  importAsset: vi.fn(),
  batchUpsertItems: vi.fn(),
  listProjects: vi.fn(),
  getProject: vi.fn(),
}));

vi.mock("@/api/http", () => ({
  workbenchApi: {
    assets: { importAsset },
    training: { batchUpsertItems, listProjects, getProject },
  },
}));

describe("useLoraProject batchImport", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
    vi.clearAllMocks();
  });

  it("sanitizes folder names and commits valid uploads even when one file fails", async () => {
    listProjects.mockResolvedValue([
      {
        name: "demo",
        preset: "locon",
        baseModel: "wai",
        predictionType: "eps",
        triggerWord: "demo",
        itemCount: 0,
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    getProject.mockResolvedValue({
      summary: {
        name: "demo",
        preset: "locon",
        baseModel: "wai",
        predictionType: "eps",
        triggerWord: "demo",
        itemCount: 0,
        updatedAt: "2026-01-01T00:00:00Z",
      },
      config: { targetSteps: 1600 },
      paths: {},
      items: [],
    });
    importAsset
      .mockResolvedValueOnce({ sha256: "a".repeat(64) })
      .mockRejectedValueOnce(new Error("413 Payload Too Large"))
      .mockResolvedValueOnce({ sha256: "b".repeat(64) });
    batchUpsertItems.mockResolvedValue({ ok: true, updatedCount: 2 });

    const notify = vi.fn();
    let api: ReturnType<typeof useLoraProject> | null = null;
    function Harness() {
      api = useLoraProject({
        active: true,
        trainingOpen: false,
        baseModelsNeeded: false,
        editingPaused: false,
        onStartJob: vi.fn(),
        onNotify: notify,
      });
      return null;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <I18nProvider locale="zh-CN">
          <QueryClientProvider client={client}>
            <Harness />
          </QueryClientProvider>
        </I18nProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(api?.selectedName).toBe("demo");
    });

    const f1 = new File(["x"], "a.png", { type: "image/png" });
    Object.defineProperty(f1, "webkitRelativePath", { value: "原画集/a.png" });
    const f2 = new File(["y"], "bad.png", { type: "image/png" });
    Object.defineProperty(f2, "webkitRelativePath", { value: "My Art (v1)/bad.png" });
    const f3 = new File(["z"], "c.png", { type: "image/png" });
    Object.defineProperty(f3, "webkitRelativePath", { value: "My Art (v1)/c.png" });

    await act(async () => {
      await api?.batchImport([f1, f2, f3], "CON");
    });

    expect(batchUpsertItems).toHaveBeenCalledWith("demo", {
      items: [
        { sha256: "a".repeat(64), groupFolder: "default", excluded: false },
        { sha256: "b".repeat(64), groupFolder: "My_Art_v1", excluded: false },
      ],
    });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("1 个文件导入失败"), "error");
  });
});
