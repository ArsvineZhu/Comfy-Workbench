// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { StudioInstancesResponse } from "@/api/compute";
import { createWorkbenchQueryClient } from "@/api/queryClient";
import { DEFAULT_COMPUTE, selectAppearance } from "@/lib/settings";
import { useBackendRuntime } from "./useBackendRuntime";

const { getStudioInstance, selectStudioInstance, pingBackendMock } = vi.hoisted(() => ({
  getStudioInstance: vi.fn(),
  selectStudioInstance: vi.fn(),
  pingBackendMock: vi.fn(async () => true),
}));
vi.mock("@/api/compute", () => ({ computeApi: { getStudioInstance, selectStudioInstance, getStatus: async () => null } }));
vi.mock("@/api/http", () => ({
  pingBackend: pingBackendMock,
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
    active: {
      id: `local:${port}`,
      name,
      url: `http://127.0.0.1:${port}`,
      kind: "local",
      online: true,
      managed: true,
      hardware: [],
    },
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
      messages: { modelsDone: "", modelVerifyOk: () => "", modelVerifyFailed: () => "", instanceSwitched: () => "", instanceOffline: "" },
    });
    return (
      <>
        <output>{runtime.instancesState?.active?.name}</output>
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

it("sets spawnError without firing queries when browser backend is unreachable", async () => {
  getStudioInstance.mockClear();
  pingBackendMock.mockResolvedValue(false);

  function Harness() {
    const [prefs, setPrefs] = useState(() => selectAppearance({}));
    const runtime = useBackendRuntime({
      space: "studio",
      hubTab: "vision",
      prefs,
      onPrefsChange: setPrefs,
      activeJobIdRef: useRef(null),
      onDiscoverRunningJob: () => undefined,
      onNotify: () => undefined,
      pingDelaysMs: [0, 0],
      messages: { modelsDone: "", modelVerifyOk: () => "", modelVerifyFailed: () => "", instanceSwitched: () => "", instanceOffline: "" },
    });
    return (
      <>
        <span data-testid="connecting">{String(runtime.connecting)}</span>
        <span data-testid="error">{runtime.spawnError ?? ""}</span>
      </>
    );
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const client = createWorkbenchQueryClient();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(container.querySelector("[data-testid='connecting']")?.textContent).toBe("false");
    expect(container.querySelector("[data-testid='error']")?.textContent).toContain("无法连接到本地后端服务");
    expect(getStudioInstance).not.toHaveBeenCalled();
  } finally {
    pingBackendMock.mockResolvedValue(true);
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
