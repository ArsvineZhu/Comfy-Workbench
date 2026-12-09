// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { selectAppearance } from "@/lib/settings";
import { App } from "./App";

const state = vi.hoisted(() => ({ online: false }));
vi.mock("@/hooks/useBackendRuntime", () => ({ useBackendRuntime: () => ({
  backendOnline: state.online, connecting: !state.online, spawnError: null, systemInfo: null,
  instancesState: null, computeStatus: null, models: [], jobs: [], downloadingModelId: null, verifyingModelId: null,
  refreshEnvironment: vi.fn(), refreshCompute: vi.fn(), refreshJobsList: vi.fn(),
  handleSelectInstance: vi.fn(), handleUpdateSettings: vi.fn(), handleDownloadModel: vi.fn(), handleVerifyModel: vi.fn(), handlePrefsPatch: vi.fn(),
}) }));
vi.mock("@/api/studioEvents", () => ({ subscribeStudioEvents: () => () => undefined }));
vi.mock("@/components/StudioEnvironmentPopover", () => ({ StudioEnvironmentPopover: () => null }));
vi.mock("@/studio/components/StudioWorkspace", () => ({ StudioWorkspace: () => <main>Editable studio</main> }));

it("waits for the backend before opening Studio and keeps the workspace open during a temporary disconnect", async () => {
  state.online = false;
  window.history.replaceState(null, "", "/studio");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => root.render(<App initialAppearance={selectAppearance({ locale: "en-US", appearance: "dark" })} />);
  try {
    await act(async () => { render(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("Starting local service");
    expect(container.textContent).not.toContain("Editable studio");

    state.online = true;
    await act(async () => { render(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("Editable studio");

    state.online = false;
    await act(async () => render());
    expect(container.textContent).toContain("Editable studio");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
