// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComputeStatusSummary, SettingsSchema } from "@comfy-workbench/protocol";
import { createWorkbenchQueryClient } from "@/api/http";
import { I18nProvider } from "@/i18n";
import { selectAppearance } from "@/lib/appearance";
import { useBackendRuntime } from "@/hooks/useBackendRuntime";

function makeComputeStatus(name: string, port: number): ComputeStatusSummary {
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
    tunnel: { active: false, online: false },
    colabAuth: { authenticated: false },
    localManagedRunning: false,
    stageCatalog: { defaultProfile: "wai", profiles: [], models: [] },
  };
}

function makeEmptySchema(): SettingsSchema {
  return { categories: { compute: {}, appearance: {}, runtime: {}, intelligence: {} } };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function openSseResponse(signal?: AbortSignal | null): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal?.aborted) {
        controller.close();
        return;
      }
      signal?.addEventListener("abort", () => {
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
      }, { once: true });
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("useBackendRuntime transport invariants", () => {
  it("keeps the selected instance when an earlier compute/status lookup resolves later", async () => {
    const deferredStatus: { resolve?: (res: Response) => void } = {};
    let statusCalls = 0;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url, "http://127.0.0.1").pathname;
      if (pathname === "/health") {
        return Promise.resolve(jsonResponse({ ok: true, version: "2.0.0" }));
      }
      if (pathname === "/api/system/info") {
        return Promise.resolve(jsonResponse({
          version: "2.0.0",
          apiVersion: 2,
          principal: { kind: "owner" },
          dictionaryRevision: "rev-1",
          dictionaryEntryCount: 0,
        }));
      }
      if (pathname === "/api/settings") {
        return Promise.resolve(jsonResponse({}));
      }
      if (pathname === "/api/settings/schema") {
        return Promise.resolve(jsonResponse(makeEmptySchema()));
      }
      if (pathname === "/api/jobs") {
        return Promise.resolve(jsonResponse([]));
      }
      if (pathname === "/api/models") {
        return Promise.resolve(jsonResponse({ entries: [] }));
      }
      if (pathname === "/api/events") {
        return Promise.resolve(openSseResponse(init?.signal));
      }
      if (pathname === "/api/compute/status") {
        statusCalls += 1;
        return new Promise<Response>((resolve) => {
          deferredStatus.resolve = resolve;
        });
      }
      if (pathname === "/api/compute/active") {
        return Promise.resolve(jsonResponse(makeComputeStatus("Selected GPU", 8195)));
      }
      return Promise.reject(new Error(`Unexpected request: ${pathname}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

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
        messages: {
          modelsDone: "",
          modelVerifyOk: () => "",
          modelVerifyFailed: () => "",
          instanceSwitched: () => "",
          instanceOffline: "",
        },
      });
      return (
        <>
          <span data-testid="online">{String(runtime.backendOnline)}</span>
          <span data-testid="rev">{runtime.systemInfo?.dictionaryRevision ?? ""}</span>
          <output>{runtime.instancesState?.active?.name ?? ""}</output>
          <button type="button" onClick={() => void runtime.handleSelectInstance("http://127.0.0.1:8195")}>
            Select
          </button>
          <button type="button" onClick={() => void runtime.refreshEnvironment()}>
            Refresh
          </button>
        </>
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    const client = createWorkbenchQueryClient();
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <I18nProvider locale="en-US">
              <Harness />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await vi.waitFor(() => {
        expect(statusCalls).toBe(1);
        expect(container.querySelector("[data-testid='online']")?.textContent).toBe("true");
        expect(container.querySelector("[data-testid='rev']")?.textContent).toBe("rev-1");
      });

      await act(async () => {
        container.querySelectorAll("button")[0]?.click();
      });
      await vi.waitFor(() => {
        expect(container.querySelector("output")?.textContent).toBe("Selected GPU");
      });

      await act(async () => {
        deferredStatus.resolve?.(jsonResponse(makeComputeStatus("Old GPU", 8188)));
      });
      await act(async () => {
        container.querySelectorAll("button")[1]?.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(container.querySelector("output")?.textContent).toBe("Selected GPU");
      expect(statusCalls).toBe(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      client.clear();
    }
  });

  it("sets localized spawnError without firing queries when backend /health is unreachable", async () => {
    const requestedPaths: string[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const pathname = new URL(url, "http://127.0.0.1").pathname;
      requestedPaths.push(pathname);
      return Promise.reject(new TypeError("Failed to fetch"));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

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
        messages: {
          modelsDone: "",
          modelVerifyOk: () => "",
          modelVerifyFailed: () => "",
          instanceSwitched: () => "",
          instanceOffline: "",
        },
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
    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={client}>
            <I18nProvider locale="en-US">
              <Harness />
            </I18nProvider>
          </QueryClientProvider>,
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
      });

      expect(container.querySelector("[data-testid='connecting']")?.textContent).toBe("false");
      expect(container.querySelector("[data-testid='error']")?.textContent).not.toBe("");
      expect(requestedPaths.every((path) => path === "/health")).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
      client.clear();
    }
  });

  it("maps Tauri E_SIDECAR_* spawn errors to localized copy without leaking host paths", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    for (const [rawErr, expectedLocalized] of [
      [
        "E_SIDECAR_LOCK: mutex poisoned\nlog: C:\\secret\\runtime.log",
        "Workbench internal state lock failed. Please retry.",
      ],
      [
        "E_SIDECAR_EXITED: exited (1)\nlog: C:\\secret\\sidecar.log",
        "The backend service exited unexpectedly. Try restarting.",
      ],
    ] as const) {
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        value: {
          invoke: async () => ({ baseUrl: "", token: "", spawnError: rawErr }),
        },
      });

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
          messages: {
            modelsDone: "",
            modelVerifyOk: () => "",
            modelVerifyFailed: () => "",
            instanceSwitched: () => "",
            instanceOffline: "",
          },
        });
        return <span data-testid="spawn-err">{runtime.spawnError ?? ""}</span>;
      }

      const container = document.createElement("div");
      const root = createRoot(container);
      const client = createWorkbenchQueryClient();
      try {
        await act(async () => {
          root.render(
            <QueryClientProvider client={client}>
              <I18nProvider locale="en-US">
                <Harness />
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        await vi.waitFor(() => {
          const text = container.querySelector("[data-testid='spawn-err']")?.textContent ?? "";
          expect(text).toBe(expectedLocalized);
          expect(text).not.toContain("C:\\secret");
          expect(text).not.toContain("E_SIDECAR_");
        });
      } finally {
        await act(async () => {
          root.unmount();
        });
        client.clear();
      }
    }
  });
});
