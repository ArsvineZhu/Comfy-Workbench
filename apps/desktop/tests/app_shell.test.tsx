import { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  APIError,
  ConfigDescriptor,
  ConfigEntryView,
  HostStatus,
  JobView,
} from "@comfy-workbench/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app/App";
import { BootFailureScreen } from "@/app/BootFailureScreen";
import { I18nProvider } from "@/infra/i18n";
import { configureTestTransport } from "@/infra/ipc";
import { createWorkbenchQueryClient, liveJobStreamStore } from "@/infra/query";

const READY_STATUS: HostStatus = {
  kind: "ready",
  build: "20261215",
  dataDir: "D:/wb-data",
  activeTarget: "local-gpu",
  runningJobs: 2,
  openProposals: 1,
  pendingApprovals: 1,
  pendingLogins: 0,
  uiTuning: {
    paletteIntervalMs: 180,
    sampleSide: 28,
    hueFamilies: 20,
    previewMaxColors: 3,
    jobLogMaxLines: 2500,
    subjectCanvasMaxPreviewPx: 960,
    loraGroupChipLimit: 5,
    loraFlatChipLimit: 10,
  },
};

const TEST_SCHEMA: readonly ConfigDescriptor[] = [
  {
    key: "appearance.locale",
    kind: "enum",
    default: "en-US",
    choices: ["zh-CN", "en-US"],
    carrier: "preferences",
    audience: "owner",
    effect: "immediate",
    impact: "Display language",
    surface: "appearance.theme",
  },
  {
    key: "compute.visionTarget",
    kind: "enum",
    default: "auto",
    choices: ["auto", "cloud", "local"],
    carrier: "preferences",
    audience: "owner",
    effect: "immediate",
    impact: "Vision compute mode",
    surface: "compute.routing",
  },
  {
    key: "compute.maxWorkers",
    kind: "bool",
    default: false,
    carrier: "tuning",
    audience: "owner",
    effect: "restart",
    impact: "Requires host restart",
    surface: "compute.local",
  },
  {
    key: "internal.secretKnob",
    kind: "bool",
    default: true,
    carrier: "tuning",
    audience: "internal",
    effect: "immediate",
    impact: "Hidden internal knob",
  },
];

async function waitForCondition<T>(
  probe: () => T | null | undefined | false,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = probe();
    if (hit) return hit;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  const last = probe();
  if (last) return last;
  throw new Error("Timed out waiting for async UI condition");
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  configureTestTransport(undefined);
  liveJobStreamStore.reset();
  document.body.innerHTML = "";
});

describe("Dual-Space Studio | Hub AppShell, HubShell keep-alive, shortcuts, StudioEnvironmentPopover, and 3-mode TerminalTray", () => {
  it("renders all 4 boot failure classes, syncs host uiTuning, and recovers on retry", async () => {
    const cases: ReadonlyArray<{ err: APIError; expectedClass: string }> = [
      {
        err: { code: "DATA_DIR_LOCKED", retryable: true, traceId: "tr-lock" },
        expectedClass: "DATA_DIR_LOCKED",
      },
      {
        err: { code: "DATA_SCHEMA_MISMATCH", retryable: false, traceId: "tr-mig" },
        expectedClass: "DATA_SCHEMA_MISMATCH",
      },
      {
        err: {
          code: "DATA_SCHEMA_MISMATCH",
          message: "newer incompatible schema",
          retryable: false,
          traceId: "tr-inc",
        },
        expectedClass: "DATA_SCHEMA_INCOMPATIBLE",
      },
      {
        err: { code: "DATA_DIR_UNUSABLE", retryable: false, traceId: "tr-bad" },
        expectedClass: "DATA_DIR_UNUSABLE",
      },
    ];

    const checkHost = document.createElement("div");
    const checkRoot = createRoot(checkHost);
    for (const c of cases) {
      await act(async () => {
        checkRoot.render(
          <I18nProvider locale="en-US">
            <BootFailureScreen
              status={{ ...READY_STATUS, kind: "failed", error: c.err }}
              bootError={c.err}
              onRetry={() => {}}
            />
          </I18nProvider>,
        );
      });
      expect(
        checkHost
          .querySelector("[data-testid='boot-failure-screen']")
          ?.getAttribute("data-failure-class"),
      ).toBe(c.expectedClass);
    }
    await act(async () => checkRoot.unmount());

    let bootAttempt = 0;
    configureTestTransport({
      bootStatus: async () => {
        if (++bootAttempt === 1) {
          const bootError: APIError = {
            code: "DATA_DIR_LOCKED",
            message: "locked by pid 4242",
            retryable: true,
            traceId: "trace-locked-1",
          };
          return { status: { ...READY_STATUS, kind: "failed", error: bootError }, bootError };
        }
        return { status: READY_STATUS };
      },
      callOp: async (name) =>
        name === "status"
          ? READY_STATUS
          : name === "compute.status"
            ? { activeId: "", instances: [] }
            : name === "config.list" || name === "job.list"
              ? []
              : {},
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<App queryClient={createWorkbenchQueryClient()} />);
    });

    const failEl = await waitForCondition(() =>
      host.querySelector("[data-testid='boot-failure-screen']"),
    );
    expect(failEl.getAttribute("data-failure-class")).toBe("DATA_DIR_LOCKED");
    expect(failEl.textContent).toContain("trace-locked-1");

    await act(async () => {
      (failEl.querySelectorAll("button")[2] as HTMLButtonElement | undefined)?.click();
    });
    const shellEl = await waitForCondition(() => host.querySelector("[data-testid='app-shell']"));
    expect(shellEl).not.toBeNull();
    expect(liveJobStreamStore.getUiTuning().jobLogMaxLines).toBe(2500);
    expect(liveJobStreamStore.getUiTuning().previewMaxColors).toBe(3);
    await act(async () => root.unmount());
  });

  it("navigates Studio | Hub spaces and HubShell (Vision / History / LoRA / Compute) with keep-alive, shortcuts, FooterTerminalLine, 3-mode TerminalTray, and SettingsDialog", async () => {
    const recordedCalls: Array<{ name: string; input: unknown }> = [];
    const entries: ConfigEntryView[] = [
      { descriptor: TEST_SCHEMA[0]!, value: "en-US", isDefault: true, pendingRestart: false },
      { descriptor: TEST_SCHEMA[1]!, value: "auto", isDefault: true, pendingRestart: false },
      { descriptor: TEST_SCHEMA[2]!, value: false, isDefault: true, pendingRestart: false },
    ];
    const jobs: readonly JobView[] = [
      {
        id: "job-train-live",
        kind: "lora.colab.train",
        domain: "remoteSession",
        label: "NoobAI LoCon Train",
        status: "running",
        callerId: "owner",
        traceId: "tr-train",
        progress: {
          kind: "trainingMetrics",
          phase: "training",
          step: 120,
          total: 1000,
          epoch: 1,
          totalEpochs: 10,
          loss: 0.0812,
          etaSeconds: 300,
        },
        createdAt: "2026-12-14T00:00:00Z",
        updatedAt: "2026-12-14T00:00:00Z",
      },
      {
        id: "job-approve-1",
        kind: "lora.colab.train",
        domain: "remoteSession",
        label: "Colab Training",
        status: "awaitingApproval",
        callerId: "tok-1",
        traceId: "tr-j1",
        createdAt: "2026-12-14T00:00:00Z",
        updatedAt: "2026-12-14T00:00:00Z",
      },
      {
        id: "job-secret-2",
        kind: "compute.colab.auth",
        domain: "network",
        label: "SSH Passphrase",
        status: "waitingInput",
        callerId: "owner",
        traceId: "tr-j2",
        pendingPrompt: {
          promptId: "p-9",
          title: "Enter API Token",
          message: "Paste secret token",
          secret: true,
        },
        createdAt: "2026-12-14T00:00:00Z",
        updatedAt: "2026-12-14T00:00:00Z",
      },
    ];

    configureTestTransport({
      bootStatus: async () => ({ status: READY_STATUS }),
      callOp: async (name, input) => {
        recordedCalls.push({ name, input });
        if (name === "status") return READY_STATUS;
        if (name === "compute.status") {
          return {
            activeId: "colab-l4",
            instances: [
              {
                id: "colab-l4",
                kind: "colab",
                name: "Colab L4",
                baseUrl: "http://127.0.0.1:8189",
                active: true,
                online: true,
                gpuName: "NVIDIA L4",
                vramTotalMib: 23034,
              },
            ],
          };
        }
        if (name === "config.schema") return TEST_SCHEMA;
        if (name === "config.list") return [...entries];
        if (name === "system.fonts") return { fonts: ["Inter", "JetBrains Mono"] };
        if (name === "job.list") return jobs;
        if (name === "job.output") return [];
        if (name === "job.approve") return { ...jobs[1]!, status: "running" };
        if (name === "job.input") return { ok: true };
        if (name === "runs.list") return { runs: [] };
        if (name === "batches.list") return { batches: [] };
        if (name === "assets.list") return { items: [] };
        if (name === "lora.projects.list") return [];
        if (name === "models.list") return { items: [] };
        if (name === "models.stageProfiles") return { profiles: [] };
        if (name === "models.visionSpecs") return { specs: [] };
        if (name === "config.set") {
          const p = input as { key: string; value: unknown };
          const idx = entries.findIndex((e) => e.descriptor.key === p.key);
          if (idx >= 0) {
            entries[idx] = {
              ...entries[idx]!,
              value: p.value,
              isDefault: false,
              pendingRestart: true,
            };
          }
          return { key: p.key, value: p.value, effect: "restart", pendingRestart: true };
        }
        return {};
      },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<App queryClient={createWorkbenchQueryClient()} />);
    });
    await waitForCondition(() => host.querySelector("[data-testid='app-shell']"));

    const spaceTabs = host.querySelectorAll<HTMLButtonElement>(".app-toolbar [role='tab']");
    expect(spaceTabs.length).toBe(2);
    expect(spaceTabs[0]?.textContent).toContain("Studio");
    expect(spaceTabs[1]?.textContent).toContain("Hub");
    expect(host.querySelector(".app-toolbar .segmented-control--glass")).not.toBeNull();

    expect(host.querySelector("[data-space-panel='studio']")).not.toBeNull();
    expect(host.querySelector("[data-space-panel='hub']")).toBeNull();

    const footerLine = await waitForCondition(() =>
      host.querySelector("[data-testid='footer-terminal-line']"),
    );
    expect(footerLine.textContent).toContain("E1/10");
    expect(footerLine.textContent).toContain("120/1000 (12%)");
    expect(footerLine.textContent).toContain("loss 0.0812");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true }));
    });
    const hubShell = await waitForCondition(() => host.querySelector("[data-testid='hub-shell']"));
    expect(hubShell).not.toBeNull();
    expect(host.querySelector<HTMLElement>("[data-space-panel='studio']")?.hidden).toBe(true);
    expect(host.querySelector<HTMLElement>("[data-space-panel='hub']")?.hidden).toBe(false);

    const hubNavButtons = Array.from(
      hubShell.querySelectorAll<HTMLButtonElement>(".hub-shell__nav-item"),
    );
    expect(hubNavButtons.map((b) => b.getAttribute("data-testid"))).toEqual([
      "hub-nav-vision",
      "hub-nav-runs",
      "hub-nav-lora",
      "hub-nav-compute",
    ]);

    const sidebarAside = hubShell.querySelector<HTMLElement>("aside.ui-sidebar");
    const initialSidebarState = sidebarAside?.getAttribute("data-state");
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-testid='toggle-sidebar-button']")?.click();
    });
    expect(sidebarAside?.getAttribute("data-state")).toBe(
      initialSidebarState === "open" ? "closed" : "open",
    );
    if (sidebarAside?.getAttribute("data-state") === "closed") {
      await act(async () => {
        host.querySelector<HTMLButtonElement>("[data-testid='toggle-sidebar-button']")?.click();
      });
    }

    for (const tabId of ["vision", "runs", "lora", "compute"] as const) {
      await act(async () => {
        hubShell.querySelector<HTMLButtonElement>(`[data-testid='hub-nav-${tabId}']`)?.click();
      });
      const activePanel = await waitForCondition(() => {
        const panel = host.querySelector<HTMLElement>(`[data-testid='workspace-${tabId}']`);
        if (!panel || panel.querySelector(`[data-testid='workspace-loading-${tabId}']`)) {
          return null;
        }
        return panel;
      });
      expect(activePanel.hidden).toBe(false);
    }

    for (const tabId of ["vision", "runs", "lora"] as const) {
      const preserved = host.querySelector<HTMLElement>(`[data-hub-panel='${tabId}']`);
      expect(preserved).not.toBeNull();
      expect(preserved?.hidden).toBe(true);
    }
    expect(host.querySelector<HTMLElement>("[data-hub-panel='compute']")?.hidden).toBe(false);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true }));
    });
    expect(host.querySelector<HTMLElement>("[data-space-panel='studio']")?.hidden).toBe(false);
    expect(host.querySelector<HTMLElement>("[data-space-panel='hub']")?.hidden).toBe(true);
    expect(host.querySelector("[data-hub-panel='compute']")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    });
    const tray = await waitForCondition(() =>
      host.querySelector<HTMLElement>("[data-testid='terminal-drawer']"),
    );
    expect(tray.getAttribute("data-terminal-mode")).toBe("floating");
    expect(host.querySelector("[data-testid='footer-terminal-line']")).toBeNull();

    await act(async () => {
      tray.querySelector<HTMLButtonElement>("[data-testid='terminal-mode-toggle']")?.click();
    });
    expect(
      host
        .querySelector<HTMLElement>("[data-testid='terminal-drawer']")
        ?.getAttribute("data-terminal-mode"),
    ).toBe("docked");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "K", ctrlKey: true }));
    });
    expect(host.querySelector("[data-testid='terminal-drawer']")).toBeNull();

    const approvalBanner = await waitForCondition(() =>
      host.querySelector<HTMLElement>("[data-testid='job-approval-banner']"),
    );
    await act(async () => {
      (approvalBanner.querySelectorAll("button")[1] as HTMLButtonElement).click();
    });
    await waitForCondition(() => recordedCalls.some((c) => c.name === "job.approve"));
    expect(
      (host.querySelector("[data-testid='interactive-prompt-banner'] input") as HTMLInputElement)
        .type,
    ).toBe("password");

    await act(async () => {
      (host.querySelector("[data-testid='open-settings-button']") as HTMLButtonElement).click();
    });
    const computeNavBtn = await waitForCondition(() =>
      Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(".settings-dialog__nav-btn"),
      ).find((b) => b.textContent?.includes("Compute")),
    );
    expect(document.body.querySelector("[data-config-key='internal.secretKnob']")).toBeNull();
    await act(async () => {
      computeNavBtn.click();
    });
    const maxWorkersSwitch = await waitForCondition(() =>
      document.body.querySelector<HTMLInputElement>(
        "[data-config-key='compute.maxWorkers'] input[role='switch']",
      ),
    );
    await act(async () => {
      maxWorkersSwitch.click();
    });
    await waitForCondition(() =>
      document.body.querySelector("[data-testid='pending-restart-compute.maxWorkers']"),
    );
    expect(recordedCalls.some((c) => c.name === "config.set")).toBe(true);

    await act(async () => root.unmount());
  });

  it("operates StudioEnvironmentPopover Wails controls and opens ErrorDetailDialog from notify errors", async () => {
    const recordedCalls: Array<{ name: string; input: unknown }> = [];
    configureTestTransport({
      bootStatus: async () => ({ status: READY_STATUS }),
      callOp: async (name, input) => {
        recordedCalls.push({ name, input });
        if (name === "status") return READY_STATUS;
        if (name === "config.list") {
          return [
            {
              descriptor: TEST_SCHEMA[0]!,
              value: "en-US",
              isDefault: true,
              pendingRestart: false,
            },
            {
              descriptor: TEST_SCHEMA[1]!,
              value: "auto",
              isDefault: true,
              pendingRestart: false,
            },
          ];
        }
        if (name === "job.list") return [];
        if (name === "compute.status") {
          return {
            activeId: "local-1",
            instances: [
              {
                id: "local-1",
                kind: "local",
                name: "Local RTX 4090",
                baseUrl: "http://127.0.0.1:8188",
                active: true,
                online: true,
              },
              {
                id: "colab-1",
                kind: "colab",
                name: "Colab A100",
                baseUrl: "http://127.0.0.1:8189",
                active: false,
                online: true,
              },
            ],
          };
        }
        if (name === "compute.setActive") {
          return {
            id: "colab-1",
            kind: "colab",
            name: "Colab A100",
            baseUrl: "http://127.0.0.1:8189",
            active: true,
            online: true,
          };
        }
        if (name === "models.visionSpecs") {
          return {
            specs: [
              {
                key: "pixai-tagger-v0.9",
                name: "PixAI Tagger v0.9",
                relPath: "onnx/pixai.onnx",
                url: "https://example.test/pixai.onnx",
                sizeBytes: 340_000_000,
                installed: true,
              },
              {
                key: "u2net-rembg",
                name: "U2-Net Subject Mask",
                relPath: "onnx/u2net.onnx",
                url: "https://example.test/u2net.onnx",
                sizeBytes: 176_000_000,
                installed: false,
              },
            ],
          };
        }
        if (name === "models.list") return { items: [] };
        if (name === "models.verify") {
          return {
            spec: {
              id: "pixai-tagger-v0.9",
              dest: "onnx",
              saveAs: "pixai.onnx",
              source: "hf",
              group: "vision",
              tier: "required",
              bytes: 340_000_000,
              sha256: "abc",
              installed: true,
              verified: false,
            },
            updatedAt: "2026-12-14T00:00:00Z",
          };
        }
        if (name === "models.download") {
          return {
            id: "job-dl-u2net",
            kind: "models.download",
            domain: "network",
            label: "Download U2-Net",
            status: "running",
            callerId: "owner",
            traceId: "tr-dl",
            createdAt: "2026-12-14T00:00:00Z",
            updatedAt: "2026-12-14T00:00:00Z",
          };
        }
        if (name === "config.set") {
          const p = input as { key: string; value: unknown };
          return { key: p.key, value: p.value, effect: "immediate", pendingRestart: false };
        }
        return {};
      },
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<App queryClient={createWorkbenchQueryClient()} />);
    });
    const envTrigger = await waitForCondition(() =>
      host.querySelector<HTMLButtonElement>("[data-testid='environment-popover-trigger']"),
    );
    await waitForCondition(() => envTrigger.textContent?.includes("Local RTX 4090"));

    await act(async () => {
      envTrigger.click();
    });

    const verifyBtn = await waitForCondition(() =>
      document.body.querySelector<HTMLButtonElement>(
        "[data-testid='env-verify-pixai-tagger-v0.9']",
      ),
    );
    const downloadBtn = await waitForCondition(() =>
      document.body.querySelector<HTMLButtonElement>("[data-testid='env-download-u2net-rembg']"),
    );

    const colabBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.includes("Colab A100"),
    );
    await act(async () => {
      colabBtn?.click();
    });
    await waitForCondition(() => recordedCalls.some((c) => c.name === "compute.setActive"));

    await act(async () => {
      downloadBtn.click();
    });
    await waitForCondition(() => recordedCalls.some((c) => c.name === "models.download"));

    await act(async () => {
      verifyBtn.click();
    });
    const viewDetailsBtn = await waitForCondition(() =>
      host.querySelector<HTMLButtonElement>("[data-testid='banner-view-details']"),
    );

    const manageBtn = await waitForCondition(() =>
      document.body.querySelector<HTMLButtonElement>("[data-testid='env-manage-in-hub']"),
    );
    await act(async () => {
      manageBtn.click();
    });
    await waitForCondition(() => host.querySelector("[data-testid='workspace-compute']"));

    await act(async () => {
      viewDetailsBtn.click();
    });
    const detailDialog = await waitForCondition(() =>
      document.body.querySelector("[data-testid='error-detail-dialog']"),
    );
    expect(detailDialog.textContent).toContain("PixAI Tagger v0.9");
    await act(async () => root.unmount());
  });
});
