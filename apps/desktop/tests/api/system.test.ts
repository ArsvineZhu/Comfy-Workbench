// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchJobSnapshot, withJobLogs } from "@/api/system";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("job snapshot log pagination contract", () => {
  it("preserves pendingPrompt in withJobLogs and requests incremental logs via since", async () => {
    const snap = withJobLogs({
      id: "job-drive",
      kind: "colabUp",
      label: "Start Colab session",
      status: "waitingInput",
      originPrincipalId: "owner",
      createdAt: "2026-12-08T13:40:00Z",
      pendingPrompt: {
        promptId: "colab_drivemount_auth:7:1",
        kind: "colab_drivemount_auth",
        prompt: "Google Drive access confirmation needed.",
        url: "https://accounts.google.com/auth",
      },
      nextLogSeq: 1,
    });
    expect(snap.pendingPrompt?.promptId).toBe("colab_drivemount_auth:7:1");

    const requestedUrls: string[] = [];
    const jobMeta = {
      id: "job-drive",
      kind: "colabUp",
      label: "Start Colab session",
      status: "running",
      originPrincipalId: "owner",
      createdAt: "2026-12-08T13:40:00Z",
      nextLogSeq: 4,
    };
    const logsBatch1 = [
      { jobId: "job-drive", seq: 1, timestamp: "2026-12-08T13:40:01Z", level: "info", message: "first" },
      { jobId: "job-drive", seq: 2, timestamp: "2026-12-08T13:40:02Z", level: "info", message: "second" },
    ];
    const logsBatch2 = [
      { jobId: "job-drive", seq: 3, timestamp: "2026-12-08T13:40:03Z", level: "info", message: "third" },
    ];
    let logCall = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        requestedUrls.push(url);
        if (url.includes("/logs")) {
          logCall += 1;
          return new Response(JSON.stringify(logCall === 1 ? logsBatch1 : logsBatch2), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(jobMeta), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const initial = await fetchJobSnapshot("job-drive", 0);
    expect(initial.lines).toEqual(["first", "second"]);
    expect(initial.nextOffset).toBe(2);
    expect(requestedUrls.some((u) => u.includes("/logs?since=0"))).toBe(true);

    const delta = await fetchJobSnapshot("job-drive", initial.nextOffset);
    expect(delta.lines).toEqual(["third"]);
    expect(delta.nextOffset).toBe(3);
    expect(requestedUrls.some((u) => u.includes("/logs?since=3"))).toBe(true);
  });
});
