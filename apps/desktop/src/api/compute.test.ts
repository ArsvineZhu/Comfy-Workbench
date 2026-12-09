import { afterEach, describe, expect, it, vi } from "vitest";
import { computeApi } from "./compute";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  colabTunnel: vi.fn(),
  stopLocal: vi.fn(),
}));

vi.mock("./http", async () => {
  const actual = await vi.importActual<typeof import("./http")>("./http");
  return {
    ...actual,
    workbenchApi: {
      ...actual.workbenchApi,
      compute: {
        ...actual.workbenchApi.compute,
        status: mocks.status,
        colabTunnel: mocks.colabTunnel,
        stopLocal: mocks.stopLocal,
      },
    },
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("computeApi protocol pass-through", () => {
  it("returns ComputeStatusSummary, TunnelStatus, and LocalStopResponse directly", async () => {
    mocks.status.mockResolvedValueOnce({
      active: {
        id: "colab:comfy-l4",
        kind: "colab",
        name: "Colab (comfy-l4)",
        url: "http://127.0.0.1:8188",
        online: true,
        managed: true,
        sessionName: "comfy-l4",
        hardware: [{ name: "NVIDIA L4", deviceType: "cuda", vramTotalBytes: 24_000_000_000 }],
        checkpointCount: 3,
        loraCount: 7,
      },
      instances: [
        {
          id: "colab:comfy-l4",
          kind: "colab",
          name: "Colab (comfy-l4)",
          url: "http://127.0.0.1:8188",
          online: true,
          managed: true,
          sessionName: "comfy-l4",
          hardware: [],
          checkpointCount: 3,
          loraCount: 7,
        },
      ],
      tunnel: { active: true, online: true, session: "comfy-l4", localPort: 8188, remotePort: 8188, url: "http://127.0.0.1:8188" },
      colabAuth: { authenticated: true, account: "dev@example.com" },
      colabUsage: { balance: 42.5, rateHourly: 2.0, activeAssignments: 1, estimatedHours: 21.3 },
      localConfig: { mode: "managed", comfyRoot: "C:/ComfyUI", port: 8188, listen: "127.0.0.1", installed: true },
      localManagedRunning: true,
      stageCatalog: { defaultProfile: "wai", profiles: [], models: [] },
    });

    const status = await computeApi.getStatus();
    expect(status.colabAuth.authenticated).toBe(true);
    expect(status.colabUsage).toEqual({
      balance: 42.5,
      rateHourly: 2.0,
      activeAssignments: 1,
      estimatedHours: 21.3,
    });
    expect(status.localConfig?.port).toBe(8188);
    expect(status.instances[0]?.checkpointCount).toBe(3);
    expect(status.instances[0]?.loraCount).toBe(7);

    mocks.colabTunnel.mockResolvedValueOnce({ active: true, online: false, url: "http://127.0.0.1:8188" });
    const tunnelRes = await computeApi.colabTunnel({ session: "comfy-l4" });
    expect(tunnelRes).toEqual({ active: true, online: false, url: "http://127.0.0.1:8188" });

    mocks.stopLocal.mockResolvedValueOnce({ stopped: true });
    expect(await computeApi.localStop()).toEqual({ stopped: true });
  });
});
