// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StudioInstancesResponse } from "@/api/compute";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { DEFAULT_COMPUTE, selectAppearance } from "@/lib/settings";
import { useBackendRuntime } from "./useBackendRuntime";

const { getStudioInstance, selectStudioInstance } = vi.hoisted(() => ({
  getStudioInstance: vi.fn(),
  selectStudioInstance: vi.fn(),
}));
vi.mock("@/api/compute", () => ({ computeApi: { getStudioInstance, selectStudioInstance, getStatus: async () => null } }));
vi.mock("@/api/http", () => ({
  pingBackend: async () => true,
  establishBrowserAuthSession: async () => undefined,
  formatErrorNotice: (err: unknown) => ({ message: err instanceof Error ? err.message : String(err) }),
}));
vi.mock("@/api/studioEvents", () => ({ subscribeStudioEvents: () => () => undefined }));
vi.mock("@/api/system", () => ({
  systemApi: {
    listJobs: async () => ({ jobs: [] }),
    getModelsStatus: async () => ({ models: [] }),
    getSystemInfo: async () => ({
      dataDir: "", repoRoot: "", loraProjectsDir: "", blobsDir: "",
      settings: { ...DEFAULT_COMPUTE, ...selectAppearance({}) },
    }),
  },
}));
vi.mock("@/lib/platform", () => ({ getBackendConfig: async () => ({ spawnError: null }) }));

function status(name: string, port: number): StudioInstancesResponse {
  return {
    active: { name, url: `http://127.0.0.1:${port}`, kind: "local", online: true, hardware: [] },
    instances: [],
  };
}

it("keeps the selected instance when a pre-selection lookup finishes later", async () => {
  const deferred: { resolve?: (state: StudioInstancesResponse) => void } = {};
  getStudioInstance.mockReturnValue(new Promise<StudioInstancesResponse>((resolve) => { deferred.resolve = resolve; }));
  selectStudioInstance.mockResolvedValue(status("Selected GPU", 8195));

  function Harness() {
    const [prefs, setPrefs] = useState(() => selectAppearance({}));
    const runtime = useBackendRuntime({
      space: "studio", hubTab: "vision", prefs, onPrefsChange: setPrefs,
      activeJobIdRef: useRef(null), onDiscoverRunningJob: () => undefined, onNotify: () => undefined,
      messages: { modelsDone: "", instanceSwitched: () => "", instanceOffline: "" },
    });
    return (
      <>
        <output>{runtime.instancesState?.active.name}</output>
        <button onClick={() => void runtime.handleSelectInstance("http://127.0.0.1:8195")}>Select</button>
        <button onClick={() => void runtime.refreshEnvironment()}>Refresh environment</button>
      </>
    );
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
    expect(getStudioInstance).toHaveBeenCalledTimes(1);
    await act(async () => { container.querySelectorAll("button")[0]?.click(); });
    await act(async () => { deferred.resolve?.(status("Old GPU", 8188)); });
    await act(async () => { container.querySelectorAll("button")[1]?.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector("output")?.textContent).toBe("Selected GPU");
    expect(getStudioInstance).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
