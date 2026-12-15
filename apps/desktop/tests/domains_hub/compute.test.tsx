import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobView, ModelSpec } from "@comfy-workbench/protocol";
import * as ipc from "../../src/infra/ipc";
import { ComputeWorkspaceView } from "../../src/domains/compute";
import { mountDomainView } from "./testHarness";

const PROTECTED_JOB: JobView = {
  id: "job-colab-up-1",
  kind: "compute.colab.up",
  domain: "remoteSession",
  label: "Provision Colab L4",
  status: "awaitingApproval",
  callerId: "tok_agent",
  traceId: "tr_colab_1",
  createdAt: "2026-12-14T00:00:00Z",
  updatedAt: "2026-12-14T00:00:00Z",
};

const CONFIRM_ONLY_MOUNT_JOB: JobView = {
  id: "job-colab-up-1",
  kind: "compute.colab.up",
  domain: "remoteSession",
  label: "Provision Colab L4",
  status: "waitingInput",
  callerId: "owner",
  traceId: "tr_colab_1",
  pendingPrompt: {
    promptId: "prm_drive_mount",
    title: "Mount Google Drive",
    message: "Authorize Colab Google Drive mount and click Continue.",
    secret: false,
    confirmOnly: true,
    url: "https://accounts.google.com/o/oauth2/auth?drive=1",
  },
  createdAt: "2026-12-14T00:00:00Z",
  updatedAt: "2026-12-14T00:00:02Z",
};

const MODEL_SPEC: ModelSpec = {
  id: "noobai_vpred_10",
  dest: "checkpoints",
  saveAs: "NoobAI-XL-vpred-v1.0.safetensors",
  source: "hf",
  group: "checkpoints",
  tier: "required",
  bytes: 6_938_000_000,
  sha256: "b".repeat(64),
  installed: true,
  verified: false,
};

const OPTIONAL_MODEL_SPEC: ModelSpec = {
  id: "detail_tweaker_xl",
  dest: "loras",
  saveAs: "detail_tweaker_xl.safetensors",
  source: "hf",
  group: "loras",
  tier: "optionalExtra",
  bytes: 54_000_000,
  sha256: "c".repeat(64),
  installed: true,
  verified: true,
};

describe("ComputeWorkspaceView behavioral integration", () => {
  afterEach(() => vi.restoreAllMocks());

  it("renders preflight diagnostics, forwards tiers/include/includeDriveLoras to Colab ops, handles confirmOnly prompts, and verifies models", async () => {
    const callSpy = vi.spyOn(ipc, "callOp").mockImplementation(async (name) => {
      switch (name) {
        case "compute.status":
          return {
            activeId: "local",
            instances: [
              {
                id: "local",
                kind: "local",
                name: "Local ComfyUI",
                baseUrl: "http://127.0.0.1:8188",
                active: true,
                online: false,
                gpuName: "RTX 4090",
              },
            ],
          };
        case "compute.preflight":
          return {
            localGpuAvailable: true,
            driverRelease: "572.16",
            pythonReady: true,
            visionModelsReady: true,
            colabAuthed: true,
            summaryCode: "READY",
          };
        case "models.list":
          return {
            items: [
              { spec: MODEL_SPEC, updatedAt: "2026-12-14T00:00:00Z" },
              { spec: OPTIONAL_MODEL_SPEC, updatedAt: "2026-12-14T00:00:00Z" },
            ],
          };
        case "models.stageProfiles":
          return {
            profiles: [
              { name: "wai", groups: ["checkpoints"], totalBytes: 6_938_000_000, modelsCount: 1 },
            ],
          };
        case "models.visionSpecs":
          return {
            specs: [
              {
                key: "u2net",
                name: "U2-Net",
                relPath: "u2net/u2net.onnx",
                url: "https://example.com/u2net.onnx",
                sizeBytes: 176_000_000,
                installed: true,
              },
            ],
          };
        case "compute.local.start":
          return {
            id: "local",
            kind: "local",
            name: "Local ComfyUI",
            baseUrl: "http://127.0.0.1:8188",
            active: true,
            online: true,
          };
        case "compute.colab.up":
          return PROTECTED_JOB;
        case "job.approve":
          return CONFIRM_ONLY_MOUNT_JOB;
        case "job.input":
          return { ok: true };
        case "models.verify":
          return { spec: { ...MODEL_SPEC, verified: true }, updatedAt: "2026-12-14T00:00:01Z" };
        default:
          throw new Error(`Unexpected op ${name}`);
      }
    });

    const view = await mountDomainView(<ComputeWorkspaceView />);
    try {
      expect(view.container.textContent).toContain("572.16");
      await view.clickText("Start Local");
      expect(callSpy).toHaveBeenCalledWith("compute.local.start", {
        host: "127.0.0.1",
        port: 8188,
      });

      await view.clickText("Colab & SSH Tunnel");
      await view.clickText("Optional Models");
      await view.clickText("detail_tweaker_xl.safetensors");
      const driveSwitch = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Include Google Drive LoRAs"]',
      );
      expect(driveSwitch).not.toBeNull();
      await act(async () => {
        driveSwitch?.click();
      });
      await view.flush();
      await view.clickText("Launch & Connect");
      expect(callSpy).toHaveBeenCalledWith(
        "compute.colab.up",
        expect.objectContaining({
          gpu: "L4",
          stageProfile: "wai",
          tiers: ["required", "styleLora", "characterLora"],
          include: ["detail_tweaker_xl"],
          includeDriveLoras: true,
        }),
      );

      expect(view.container.textContent).toContain("Protected Action");
      await view.clickText("Approve");
      expect(callSpy).toHaveBeenCalledWith("job.approve", { id: "job-colab-up-1" });

      // confirmOnly Drive mount prompt renders InteractivePromptBanner without deadlocked text input
      expect(view.container.querySelector("a[href^='https://accounts.google.com']")).not.toBeNull();
      await view.clickText("Continue", true);
      expect(callSpy).toHaveBeenCalledWith("job.input", {
        id: "job-colab-up-1",
        promptId: "prm_drive_mount",
        value: "",
      });

      await view.clickText("Models & Stage Profiles");
      await view.clickText("Verify");
      expect(callSpy).toHaveBeenCalledWith("models.verify", { id: "noobai_vpred_10" });
    } finally {
      await view.unmount();
    }
  });

  it("opens Colab GoogleAuthDialog for already-authenticated state without triggering authStart loop", async () => {
    let authStartCount = 0;
    vi.spyOn(ipc, "callOp").mockImplementation(async (name) => {
      switch (name) {
        case "compute.status":
          return {
            activeId: "colab",
            instances: [
              {
                id: "colab",
                kind: "colab",
                name: "Colab L4",
                baseUrl: "http://127.0.0.1:8189",
                active: true,
                online: true,
              },
            ],
          };
        case "compute.preflight":
          return {
            localGpuAvailable: true,
            pythonReady: true,
            visionModelsReady: true,
            colabAuthed: true,
            summaryCode: "READY",
          };
        case "models.list":
          return { items: [{ spec: MODEL_SPEC, updatedAt: "2026-12-14T00:00:00Z" }] };
        case "models.stageProfiles":
          return { profiles: [] };
        case "models.visionSpecs":
          return { specs: [] };
        case "compute.colab.authStart":
          authStartCount += 1;
          return {
            authUrl: "https://accounts.google.com/o/oauth2/auth",
            state: "st_1",
            hint: "Paste code",
          };
        default:
          throw new Error(`Unexpected op ${name}`);
      }
    });

    const view = await mountDomainView(<ComputeWorkspaceView />);
    try {
      await view.clickText("Colab Authorized");
      await view.flush();
      expect(authStartCount).toBe(0);
      expect(document.body.textContent).toContain("Authorized");
      expect(document.body.textContent).toContain("Provisions a Colab GPU runtime");

      await view.clickText("Switch");
      await view.flush();
      expect(authStartCount).toBe(1);
      expect(document.body.textContent).toContain("Open Google Sign-In");
      expect(document.body.textContent).toContain("Paste authorization code after signing in");
    } finally {
      await view.unmount();
    }
  });
});
