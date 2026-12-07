// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "@/api/http";
import type { JobSnapshot } from "@/api/system";
import { useJobPoller } from "./useJobPoller";

const { getJob } = vi.hoisted(() => ({ getJob: vi.fn() }));
vi.mock("@/api/system", () => ({ systemApi: { getJob } }));

const initial: JobSnapshot = {
  id: "job", kind: "colab-up", label: "Cloud", status: "running",
  startedAt: "2026-01-01T00:00:00Z", finishedAt: null,
  lines: ["checking"], nextOffset: 1, result: null, error: null,
};

afterEach(() => {
  getJob.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps retrying after a temporary connection failure and resumes the task log", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (let count = 0; count < 6; count += 1) getJob.mockRejectedValueOnce(new Error("offline"));
  getJob.mockResolvedValue({ ...initial, status: "succeeded", lines: ["ready"], nextOffset: 2 });
  const finished = vi.fn();

  function Harness() {
    const poller = useJobPoller(finished);
    return (
      <>
        <button onClick={() => poller.attachJob(initial)}>Attach</button>
        <output>{poller.reconnecting ? "reconnecting" : poller.activeJob?.lines.join(",")}</output>
      </>
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Harness />));
    await act(async () => { container.querySelector("button")?.click(); });
    expect(container.querySelector("output")?.textContent).toBe("reconnecting");
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(container.querySelector("output")?.textContent).toBe("checking,ready");
    expect(finished).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("reports a missing local task instead of retrying forever", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  getJob.mockRejectedValue(new ApiError("not found", { status: 404 }));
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
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(getJob).toHaveBeenCalledTimes(1);
    expect(finished).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});
