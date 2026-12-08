import { afterEach, describe, expect, it, vi } from "vitest";
import { computeApi } from "./compute";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  getSettings: vi.fn(),
  colabTunnel: vi.fn(),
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
      },
      system: {
        ...actual.workbenchApi.system,
        getSettings: mocks.getSettings,
      },
    },
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("computeApi status and tunnel mapping", () => {
  it("maps colabUsage, colabUsageError, localConfig, sessionName, and tunnel online state", async () => {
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
        },
      ],
      tunnel: { active: true, online: true, session: "comfy-l4", localPort: 8188, remotePort: 8188, url: "http://127.0.0.1:8188" },
      colabAuth: { authenticated: true, account: "dev@example.com" },
      colabUsage: { balance: 42.5, rateHourly: 2.0, activeAssignments: 1, estimatedHours: 21.3 },
      localConfig: { mode: "managed", comfyRoot: "C:/ComfyUI", port: 8188, listen: "127.0.0.1", installed: true },
      localManagedRunning: false,
    });
    mocks.getSettings.mockResolvedValueOnce({ defaultGpu: "L4", computeTarget: "cloud", defaultStageProfile: "cunnylite" });

    const status = await computeApi.getStatus();
    expect(status.colabAvailable).toBe(true);
    expect(status.usage).toEqual({
      balance: 42.5,
      rateHourly: 2.0,
      activeAssignments: 1,
      estimatedHours: 21.3,
    });
    expect(status.localConfig).toEqual({
      mode: "managed",
      comfyRoot: "C:/ComfyUI",
      port: 8188,
      listen: "127.0.0.1",
      installed: true,
    });
    expect(status.instances[0]?.sessionName).toBe("comfy-l4");

    mocks.colabTunnel.mockResolvedValueOnce({ active: true, online: false, url: "http://127.0.0.1:8188" });
    const tunnelRes = await computeApi.colabTunnel({ session: "comfy-l4" });
    expect(tunnelRes).toEqual({ ok: true, url: "http://127.0.0.1:8188", online: false });
  });
});
