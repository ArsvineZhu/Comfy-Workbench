import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  OperationInput,
  OperationName,
  OperationOutput,
  RunView,
  TaggedEvent,
} from "@comfy-workbench/protocol";
import { RunsWorkspaceView } from "../../src/domains/runs";
import { I18nProvider } from "../../src/infra/i18n";
import {
  WorkspaceNavigationProvider,
  useWorkspaceNavigation,
  type WorkspaceNavigationState,
} from "../../src/infra/navigation";
import { WorkbenchEventSync } from "../../src/infra/query";

(globalThis as Record<string, unknown>)["IS_REACT_ACT_ENVIRONMENT"] = true;
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const callOpMock = vi.fn();
vi.mock("../../src/infra/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/infra/ipc")>();
  return {
    ...actual,
    callOp: <N extends OperationName>(name: N, input: OperationInput<N>) => callOpMock(name, input),
    subscribeEvents: (_fn: (ev: TaggedEvent) => void) => () => {},
  };
});

const SUCCEEDED_RUN: RunView = {
  submissionId: "run_ok_1",
  title: "Rooftop Sunset / Scene 1",
  state: "succeeded",
  instanceName: "Local RTX",
  instanceKind: "local",
  workflowId: "illustrious_hires.json",
  positive: "masterpiece, 1girl, rooftop, sunset",
  negative: "lowres, bad hands",
  params: {
    workflowName: "illustrious_hires.json",
    collectionId: "col_1",
    sceneId: "scn_1",
    seed: 884210,
    effectiveControls: {
      "1:ckpt_name": "noobai_vpred_10.safetensors",
      "3:steps": 28,
      "3:cfg": 5.5,
    },
  },
  createdAt: "2026-12-14T00:00:00Z",
  updatedAt: "2026-12-14T00:00:20Z",
  outputs: [
    {
      position: 0,
      nodeId: "19",
      stage: "final",
      filename: "final_0001.png",
      subfolder: "",
      assetSha256: "sha_final_1",
    },
    {
      position: 1,
      nodeId: "12",
      stage: "base",
      filename: "base_0001.png",
      subfolder: "",
      assetSha256: "sha_base_1",
    },
  ],
};

const FAILED_RUN: RunView = {
  submissionId: "run_fail_2",
  title: "Broken ControlNet Run",
  state: "failed",
  instanceName: "Local RTX",
  instanceKind: "local",
  workflowId: "controlnet_pose.json",
  positive: "1girl, standing",
  negative: "lowres",
  params: {
    workflowName: "controlnet_pose.json",
  },
  error: {
    code: "UPSTREAM_ERROR",
    message: "ComfyUI node 14 failed",
    retryable: false,
    traceId: "tr_run_fail_2",
  },
  nodeError: {
    promptId: "prompt_99",
    nodeId: "14",
    nodeType: "KSamplerAdvanced",
    exceptionType: "RuntimeError",
    exceptionMessage: "Expected all tensors to be on the same device, found cuda:0 and cpu",
    traceback: [
      'File "/comfy/execution.py", line 312, in execute',
      'File "/comfy/nodes.py", line 1480, in sample',
    ],
  },
  createdAt: "2026-12-14T00:01:00Z",
  updatedAt: "2026-12-14T00:01:04Z",
  outputs: [],
};

async function flushQueries(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

describe("RunsWorkspaceView stage filtering, compare gallery, navigation handoffs, and nodeError breakdown", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    callOpMock.mockImplementation(
      async (name: OperationName, input: unknown): Promise<OperationOutput<OperationName>> => {
        switch (name) {
          case "runs.list":
            return { runs: [SUCCEEDED_RUN, FAILED_RUN] };
          case "runs.get": {
            const id = (input as OperationInput<"runs.get">).submissionId;
            return id === FAILED_RUN.submissionId ? FAILED_RUN : SUCCEEDED_RUN;
          }
          case "runs.inputs":
            return [];
          case "batches.list":
            return { batches: [] };
          case "job.list":
            return [];
          default:
            throw new Error(`Unexpected op in Runs test: ${name}`);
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

  it("filters multi-stage outputs, toggles side-by-side compare, dispatches Open in Studio & Send to Vision handoffs, and inspects ComfyNodeErrorDetail", async () => {
    const onSelectScene = vi.fn();
    let navRef: WorkspaceNavigationState | null = null;
    function NavProbe() {
      navRef = useWorkspaceNavigation();
      return null;
    }

    await act(async () => {
      root.render(
        <I18nProvider locale="en-US">
          <WorkspaceNavigationProvider initialTab="runs">
            <NavProbe />
            <QueryClientProvider client={queryClient}>
              <WorkbenchEventSync />
              <RunsWorkspaceView onSelectScene={onSelectScene} />
            </QueryClientProvider>
          </WorkspaceNavigationProvider>
        </I18nProvider>,
      );
    });
    await flushQueries();

    expect(container.textContent).toContain("final_0001.png");
    expect(container.textContent).toContain("884210");

    const baseFilterBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Base (1)"),
    );
    expect(baseFilterBtn).toBeTruthy();
    await act(async () => baseFilterBtn!.click());
    expect(container.textContent).toContain("base_0001.png");
    expect(container.textContent).not.toContain("final_0001.png");

    const allFilterBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("All (2)"),
    );
    expect(allFilterBtn).toBeTruthy();
    await act(async () => allFilterBtn!.click());

    const visionBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Analyze image"),
    );
    expect(visionBtn).toBeTruthy();
    await act(async () => visionBtn!.click());
    expect(navRef!.inboundVisionSha).toBe("sha_final_1");
    expect(navRef!.activeTab).toBe("vision");

    const compareBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Side-by-Side"),
    );
    expect(compareBtn).toBeTruthy();
    await act(async () => compareBtn!.click());
    expect(container.querySelectorAll(".runs-compare-pane").length).toBe(2);

    const openStudioBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) =>
        b.textContent?.includes("Open Scene in Studio") ||
        b.textContent?.includes("Open in Studio"),
    );
    expect(openStudioBtn).toBeTruthy();
    await act(async () => openStudioBtn!.click());
    expect(onSelectScene).toHaveBeenCalledWith("col_1", "scn_1");
    expect(navRef!.activeTab).toBe("studio");
    expect(navRef!.inboundDraft).toEqual(
      expect.objectContaining({
        title: "Rooftop Sunset / Scene 1",
        positive: "masterpiece, 1girl, rooftop, sunset",
        negative: "lowres, bad hands",
        workflowName: "illustrious_hires.json",
        seedUsed: 884210,
        collectionId: "col_1",
        sceneId: "scn_1",
        source: "history",
      }),
    );

    const failedRunRow = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.runs-row-btn"),
    ).find((b) => b.textContent?.includes("Broken ControlNet Run"));
    expect(failedRunRow).toBeTruthy();
    await act(async () => failedRunRow!.click());
    await flushQueries();

    const errorCard = container.querySelector("[data-testid='node-error-breakdown-card']");
    expect(errorCard?.textContent).toContain("RuntimeError");
    expect(errorCard?.textContent).toContain("Node #14");
    expect(errorCard?.textContent).toContain("KSamplerAdvanced");
    expect(errorCard?.textContent).toContain("Expected all tensors to be on the same device");

    const traceToggle = Array.from(errorCard!.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Python Traceback"),
    );
    expect(traceToggle).toBeTruthy();
    await act(async () => traceToggle!.click());
    expect(errorCard?.textContent).toContain("/comfy/execution.py");
  });
});
