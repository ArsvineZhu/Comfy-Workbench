import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobView, ModelSpec } from "@comfy-workbench/protocol";
import * as ipc from "../../src/infra/ipc";
import { ComputeWorkspaceView } from "../../src/domains/compute";
import { mountDomainView } from "./testHarness";

const PROTECTED_JOB: JobView = {
  id: "job-colab-up-1", kind: "compute.colab.up", domain: "remoteSession", label: "Provision Colab L4",
  status: "awaitingApproval", callerId: "tok_agent", traceId: "tr_colab_1",
  createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z",
};
const MODEL_SPEC: ModelSpec = {
  id: "noobai_vpred_10", dest: "checkpoints", saveAs: "NoobAI-XL-vpred-v1.0.safetensors",
  source: "hf", group: "checkpoints", tier: "required", bytes: 6_938_000_000,
  sha256: "b".repeat(64), installed: true, verified: false,
};

describe("ComputeWorkspaceView behavioral integration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("renders preflight diagnostics, supervises local ComfyUI, handles RiskProtected Colab jobs, and verifies models", async () => {
    const callSpy = vi.spyOn(ipc, "callOp").mockImplementation(async (name) => {
      switch (name) {
        case "compute.status":
          return { activeId: "local", instances: [{ id: "local", kind: "local", name: "Local ComfyUI", baseUrl: "http://127.0.0.1:8188", active: true, online: false, gpuName: "RTX 4090" }] };
        case "compute.preflight":
          return { localGpuAvailable: true, driverRelease: "572.16", pythonReady: true, visionModelsReady: true, colabAuthed: true, summaryCode: "READY" };
        case "models.list":
          return { items: [{ spec: MODEL_SPEC, updatedAt: "2026-12-14T00:00:00Z" }] };
        case "models.stageProfiles":
          return { profiles: [{ name: "wai", groups: ["checkpoints"], totalBytes: 6_938_000_000, modelsCount: 1 }] };
        case "models.visionSpecs":
          return { specs: [{ key: "u2net", name: "U2-Net", relPath: "u2net/u2net.onnx", url: "https://example.com/u2net.onnx", sizeBytes: 176_000_000, installed: true }] };
        case "compute.local.start":
          return { id: "local", kind: "local", name: "Local ComfyUI", baseUrl: "http://127.0.0.1:8188", active: true, online: true };
        case "compute.colab.up":
          return PROTECTED_JOB;
        case "job.approve":
          return { ...PROTECTED_JOB, status: "running" };
        case "models.verify":
          return { spec: { ...MODEL_SPEC, verified: true }, updatedAt: "2026-12-14T00:00:01Z" };
        default:
          throw new Error(`Unexpected op ${name}`);
      }
    });

    const view = await mountDomainView(<ComputeWorkspaceView />);
    try {
      expect(view.container.textContent).toContain("572.16");
      await view.clickText("Start Local ComfyUI");
      expect(callSpy).toHaveBeenCalledWith("compute.local.start", { host: "127.0.0.1", port: 8188 });

      await view.clickText("Colab & SSH Tunnel");
      await view.clickText("Launch & Connect");
      expect(callSpy).toHaveBeenCalledWith("compute.colab.up", expect.objectContaining({ gpu: "L4", stageProfile: "wai" }));
      expect(view.container.textContent).toContain("RiskProtected");

      await view.clickText("Approve");
      expect(callSpy).toHaveBeenCalledWith("job.approve", { id: "job-colab-up-1" });

      await view.clickText("Models & Stage Profiles");
      await view.clickText("Verify");
      expect(callSpy).toHaveBeenCalledWith("models.verify", { id: "noobai_vpred_10" });
    } finally {
      await view.unmount();
    }
  });
});
