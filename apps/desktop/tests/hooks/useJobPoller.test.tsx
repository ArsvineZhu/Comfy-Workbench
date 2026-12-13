// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { WorkbenchHttpError } from "@/api/http";
import type { JobSnapshot } from "@/api/system";
import { useJobLogSnapshot } from "@/hooks/jobLogStore";
import { useJobPoller } from "@/hooks/useJobPoller";

type EventHandlers = {
  onStatusChange?: (connected: boolean) => void;
  onJobLog?: (entry: { jobId: string; seq: number; timestamp: string; level: string; message: string }) => void;
  onJobProgress?: (ev: { jobId: string; progress: NonNullable<JobSnapshot["progress"]> }) => void;
  onJobState?: (ev: { jobId: string; status: JobSnapshot["status"]; error?: string; pendingPrompt?: { promptId: string; prompt: string; kind: string; url?: string } }) => void;
};

const { getJob, subscribeStudioEvents, emit } = vi.hoisted(() => {
  const listeners = new Set<EventHandlers>();
  return {
    getJob: vi.fn(),
    subscribeStudioEvents: vi.fn((handlers: EventHandlers) => {
      listeners.add(handlers);
      return () => {
        listeners.delete(handlers);
      };
    }),
    emit: {
      status(connected: boolean) {
        for (const l of listeners) l.onStatusChange?.(connected);
      },
      log(jobId: string, message: string, seq = 2) {
        for (const l of listeners) {
          l.onJobLog?.({ jobId, seq, timestamp: "2026-01-01T00:00:01Z", level: "info", message });
        }
      },
      progress(jobId: string, progress: NonNullable<JobSnapshot["progress"]>) {
        for (const l of listeners) {
          l.onJobProgress?.({ jobId, progress });
        }
      },
      state(jobId: string, status: JobSnapshot["status"], extra?: { promptId: string; prompt: string; url?: string }) {
        for (const l of listeners) {
          l.onJobState?.({
            jobId,
            status,
            ...(extra ? { pendingPrompt: { promptId: extra.promptId, prompt: extra.prompt, kind: "confirm", ...(extra.url ? { url: extra.url } : {}) } } : {}),
          });
        }
      },
    },
  };
});

vi.mock("@/api/system", async () => {
  const actual = await vi.importActual<typeof import("@/api/system")>("@/api/system");
  return { ...actual, fetchJobSnapshot: getJob };
});
vi.mock("@/api/studioEvents", () => ({ subscribeStudioEvents }));

const initial: JobSnapshot = {
  id: "job",
  kind: "colabUp",
  label: "Cloud",
  status: "running",
  originPrincipalId: "owner",
  createdAt: "2026-01-01T00:00:00Z",
  startedAt: "2026-01-01T00:00:00Z",
  nextLogSeq: 1,
  lines: ["checking"],
  nextOffset: 1,
};

afterEach(() => {
  getJob.mockReset();
  subscribeStudioEvents.mockClear();
  vi.unstubAllGlobals();
});

it("streams live job logs and state transitions over SSE and resyncs on reconnect", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  getJob.mockRejectedValueOnce(new Error("offline"));
  getJob.mockResolvedValue({ ...initial, status: "running", lines: ["hydrated"], nextOffset: 2 });
  const finished = vi.fn();

  function Harness() {
    const poller = useJobPoller(finished);
    const logs = useJobLogSnapshot(poller.logStore);
    return (
      <>
        <button onClick={() => poller.attachJob(initial)}>Attach</button>
        <output
          data-status={poller.activeJob?.status ?? ""}
          data-action-url={poller.activeJob?.pendingPrompt?.url ?? ""}
          data-prompt-id={poller.activeJob?.pendingPrompt?.promptId ?? ""}
          data-input-prompt={poller.activeJob?.pendingPrompt?.prompt ?? ""}
          data-waiting={String(poller.activeJob?.status === "waitingInput" || Boolean(poller.activeJob?.pendingPrompt))}
          data-progress-kind={poller.activeJob?.progress?.kind ?? ""}
          data-progress-current={
            poller.activeJob?.progress?.kind === "loraTag" ? String(poller.activeJob.progress.current) : ""
          }
        >
          {poller.reconnecting ? "reconnecting" : logs.lines.join(",")}
        </output>
      </>
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => { container.querySelector("button")?.click(); });
    expect(container.querySelector("output")?.textContent).toBe("reconnecting");

    await act(async () => emit.status(true));
    expect(container.querySelector("output")?.textContent).toBe("checking,hydrated");

    await act(async () => emit.state("job", "waitingInput", { promptId: "p1", prompt: "Mount drive?", url: "https://accounts.google.com/o/oauth2/auth" }));
    const outEl = container.querySelector("output");
    expect(outEl?.getAttribute("data-status")).toBe("waitingInput");
    expect(outEl?.getAttribute("data-action-url")).toBe("https://accounts.google.com/o/oauth2/auth");
    expect(outEl?.getAttribute("data-prompt-id")).toBe("p1");
    expect(outEl?.getAttribute("data-input-prompt")).toBe("Mount drive?");
    expect(outEl?.getAttribute("data-waiting")).toBe("true");

    await act(async () => emit.state("job", "running"));
    expect(outEl?.getAttribute("data-status")).toBe("running");
    expect(outEl?.getAttribute("data-action-url")).toBe("");
    expect(outEl?.getAttribute("data-prompt-id")).toBe("");
    expect(outEl?.getAttribute("data-waiting")).toBe("false");

    await act(async () => {
      emit.progress("job", {
        kind: "loraTag",
        current: 3,
        total: 10,
        newlyTagged: 3,
        cachedHits: 1,
        failed: 0,
        backend: "cloud",
      });
    });
    expect(outEl?.getAttribute("data-progress-kind")).toBe("loraTag");
    expect(outEl?.getAttribute("data-progress-current")).toBe("3");

    await act(async () => {
      emit.log("job", "ready");
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    });
    expect(container.querySelector("output")?.textContent).toBe("checking,hydrated,ready");

    getJob.mockResolvedValue({ ...initial, status: "succeeded", lines: [], nextOffset: 3 });
    await act(async () => emit.state("job", "succeeded"));
    expect(finished).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("reports a missing local task instead of retrying forever", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  getJob.mockRejectedValue(new WorkbenchHttpError("not found", { code: "NOT_FOUND", status: 404, retryable: false }));
  const finished = vi.fn();

  function Harness() {
    const poller = useJobPoller(finished);
    return (
      <>
        <button onClick={() => poller.attachJob(initial)}>Attach</button>
        <output>{poller.missing ? "missing" : "available"}</output>
      </>
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => { container.querySelector("button")?.click(); });
    expect(container.querySelector("output")?.textContent).toBe("missing");
    expect(getJob).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
