import { act } from "react";
import { createRoot } from "react-dom/client";
import type { APIError, ConfigDescriptor, ConfigEntryView, HostStatus, JobView } from "@comfy-workbench/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { App } from "@/app/App";
import { BootFailureScreen } from "@/app/BootFailureScreen";
import { I18nProvider } from "@/infra/i18n";
import { configureTestTransport } from "@/infra/ipc";
import { createWorkbenchQueryClient, liveJobStreamStore } from "@/infra/query";

const READY_STATUS: HostStatus = { kind: "ready", build: "20261214", dataDir: "D:/wb-data", activeTarget: "local-gpu", runningJobs: 2, openProposals: 1, pendingApprovals: 1, pendingLogins: 0 };
const TEST_SCHEMA: readonly ConfigDescriptor[] = [
  { key: "appearance.locale", kind: "enum", default: "en-US", choices: ["zh-CN", "en-US"], carrier: "preferences", audience: "owner", effect: "immediate", impact: "Display language" },
  { key: "compute.maxWorkers", kind: "bool", default: false, carrier: "tuning", audience: "owner", effect: "restart", impact: "Requires host restart" },
  { key: "internal.secretKnob", kind: "bool", default: true, carrier: "tuning", audience: "internal", effect: "immediate", impact: "Hidden internal knob" },
];

async function waitForCondition<T>(probe: () => T | null | undefined | false, timeoutMs = 1500): Promise<T> {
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

beforeEach(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(() => { configureTestTransport(undefined); liveJobStreamStore.reset(); document.body.innerHTML = ""; });

describe("App boot failure classes, 5-tab shell, interactive prompts, settings, and agent flows", () => {
  it("renders all 4 boot failure classes and recovers on retry", async () => {
    const cases: ReadonlyArray<{ err: APIError; expectedClass: string }> = [
      { err: { code: "DATA_DIR_LOCKED", retryable: true, traceId: "tr-lock" }, expectedClass: "DATA_DIR_LOCKED" },
      { err: { code: "DATA_SCHEMA_MISMATCH", retryable: false, traceId: "tr-mig" }, expectedClass: "DATA_SCHEMA_MISMATCH" },
      { err: { code: "DATA_SCHEMA_MISMATCH", message: "newer incompatible schema", retryable: false, traceId: "tr-inc" }, expectedClass: "DATA_SCHEMA_INCOMPATIBLE" },
      { err: { code: "DATA_DIR_UNUSABLE", retryable: false, traceId: "tr-bad" }, expectedClass: "DATA_DIR_UNUSABLE" },
    ]; const checkHost = document.createElement("div"); const checkRoot = createRoot(checkHost);
    for (const c of cases) {
      await act(async () => {
        checkRoot.render(
          <I18nProvider locale="en-US">
            <BootFailureScreen status={{ ...READY_STATUS, kind: "failed", error: c.err }} bootError={c.err} onRetry={() => {}} />
          </I18nProvider>,
        );
      }); expect(checkHost.querySelector("[data-testid='boot-failure-screen']")?.getAttribute("data-failure-class")).toBe(c.expectedClass);
    }
    await act(async () => checkRoot.unmount()); let bootAttempt = 0;
    configureTestTransport({
      bootStatus: async () => {
        if (++bootAttempt === 1) {
          const bootError: APIError = { code: "DATA_DIR_LOCKED", message: "locked by pid 4242", retryable: true, traceId: "trace-locked-1" };
          return { status: { ...READY_STATUS, kind: "failed", error: bootError }, bootError };
        }
        return { status: READY_STATUS };
      },
      callOp: async (name) => (name === "status" ? READY_STATUS : name === "config.list" || name === "job.list" ? [] : {}),
    }); const host = document.createElement("div"); document.body.appendChild(host); const root = createRoot(host); await act(async () => { root.render(<App queryClient={createWorkbenchQueryClient()} />); });
    const failEl = await waitForCondition(() => host.querySelector("[data-testid='boot-failure-screen']"));
    expect(failEl.getAttribute("data-failure-class")).toBe("DATA_DIR_LOCKED"); expect(failEl.textContent).toContain("trace-locked-1");
    await act(async () => {
      (failEl.querySelectorAll("button")[2] as HTMLButtonElement | undefined)?.click();
    });
    const shellEl = await waitForCondition(() => host.querySelector("[data-testid='app-shell']"));
    expect(shellEl).not.toBeNull();
    await act(async () => root.unmount());
  });

  it("navigates all 5 lazy/keep-alive tabs, approves/inputs interactive jobs, and updates schema settings", async () => {
    const recordedCalls: Array<{ name: string; input: unknown }> = []; const entries: ConfigEntryView[] = [{ descriptor: TEST_SCHEMA[0]!, value: "en-US", isDefault: true, pendingRestart: false }, { descriptor: TEST_SCHEMA[1]!, value: false, isDefault: true, pendingRestart: false }];
    const jobs: readonly JobView[] = [
      { id: "job-approve-1", kind: "lora.colab.train", domain: "remoteSession", label: "Colab Training", status: "awaitingApproval", callerId: "tok-1", traceId: "tr-j1", createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z" },
      {
        id: "job-secret-2", kind: "compute.colab.auth", domain: "network", label: "SSH Passphrase", status: "waitingInput", callerId: "owner", traceId: "tr-j2",
        pendingPrompt: { promptId: "p-9", title: "Enter API Token", message: "Paste secret token", secret: true },
        createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z",
      },
    ];
    configureTestTransport({
      bootStatus: async () => ({ status: READY_STATUS }),
      callOp: async (name, input) => {
        recordedCalls.push({ name, input });
        if (name === "status") return READY_STATUS;
        if (name === "config.schema") return TEST_SCHEMA;
        if (name === "config.list") return entries;
        if (name === "system.fonts") return { fonts: ["Inter", "JetBrains Mono"] };
        if (name === "job.list") return jobs;
        if (name === "job.approve") return { ...jobs[0]!, status: "running" };
        if (name === "job.input") return { ok: true };
        if (name === "config.set") {
          const p = input as { key: string; value: unknown };
          return { key: p.key, value: p.value, effect: "restart", pendingRestart: true };
        }
        return {};
      },
    });
    const host = document.createElement("div"); document.body.appendChild(host); const root = createRoot(host);
    await act(async () => { root.render(<App queryClient={createWorkbenchQueryClient()} />); });
    await waitForCondition(() => host.querySelector("[data-testid='app-shell']"));

    // Before visiting secondary tabs, only Studio is mounted; secondary lazy workspaces stay unmounted.
    expect(host.querySelector("[data-workspace-panel='studio']")).not.toBeNull();
    expect(host.querySelector("[data-workspace-panel='runs']")).toBeNull();
    expect(host.querySelector("[data-workspace-panel='vision']")).toBeNull();
    expect(host.querySelector("[data-workspace-panel='compute']")).toBeNull();
    expect(host.querySelector("[data-workspace-panel='lora']")).toBeNull();

    const tabs = host.querySelectorAll(".app-toolbar [role='tab']"); expect(tabs.length).toBe(5);
    for (const [idx, tabId] of ["studio", "runs", "vision", "compute", "lora"].entries()) {
      await act(async () => { (tabs[idx] as HTMLButtonElement).click(); });
      const activePanel = await waitForCondition(() => {
        const panel = host.querySelector<HTMLElement>(`[data-testid='workspace-${tabId}']`);
        if (!panel) return null;
        if (panel.querySelector(`[data-testid='workspace-loading-${tabId}']`)) return null;
        return panel;
      });
      expect(activePanel.hidden).toBe(false);
    }

    // Keep-alive invariant: once visited, all 5 workspace panels remain mounted with inactive ones hidden.
    for (const tabId of ["studio", "runs", "vision", "compute"] as const) {
      const preserved = host.querySelector<HTMLElement>(`[data-workspace-panel='${tabId}']`);
      expect(preserved).not.toBeNull();
      expect(preserved?.hidden).toBe(true);
    }
    expect(host.querySelector<HTMLElement>("[data-workspace-panel='lora']")?.hidden).toBe(false);

    const approvalBanner = await waitForCondition(() => host.querySelector<HTMLElement>("[data-testid='job-approval-banner']"));
    await act(async () => {
      (approvalBanner.querySelectorAll("button")[1] as HTMLButtonElement).click();
    });
    await waitForCondition(() => recordedCalls.some((c) => c.name === "job.approve"));
    expect((host.querySelector("[data-testid='interactive-prompt-banner'] input") as HTMLInputElement).type).toBe("password");

    await act(async () => {
      (host.querySelector("[data-testid='open-settings-button']") as HTMLButtonElement).click();
    });
    const computeNavBtn = await waitForCondition(() =>
      Array.from(document.body.querySelectorAll<HTMLButtonElement>(".settings-dialog__nav-btn")).find((b) =>
        b.textContent?.includes("Compute"),
      ),
    );
    expect(document.body.querySelector("[data-config-key='internal.secretKnob']")).toBeNull();
    await act(async () => { computeNavBtn.click(); });
    const maxWorkersSwitch = await waitForCondition(() =>
      document.body.querySelector<HTMLInputElement>("[data-config-key='compute.maxWorkers'] input[role='switch']"),
    );
    await act(async () => {
      maxWorkersSwitch.click();
    });
    await waitForCondition(() => document.body.querySelector("[data-testid='pending-restart-compute.maxWorkers']"));
    expect(recordedCalls.some((c) => c.name === "config.set")).toBe(true);
    await act(async () => root.unmount());
  });
});
