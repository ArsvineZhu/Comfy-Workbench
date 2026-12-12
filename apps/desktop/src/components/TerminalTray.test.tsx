// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchJobSnapshot, type JobSnapshot, withJobLogs } from "@/api/system";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { TerminalTray } from "./TerminalTray";

const httpMocks = vi.hoisted(() => ({
  getJob: vi.fn(),
  getJobLogs: vi.fn(),
  submitJobInput: vi.fn(),
  approveJob: vi.fn(),
}));

vi.mock("@/api/http", async () => {
  const actual = await vi.importActual<typeof import("@/api/http")>("@/api/http");
  return {
    ...actual,
    workbenchApi: {
      ...actual.workbenchApi,
      jobs: {
        ...actual.workbenchApi.jobs,
        getJob: httpMocks.getJob,
        getJobLogs: httpMocks.getJobLogs,
        submitJobInput: httpMocks.submitJobInput,
        approveJob: httpMocks.approveJob,
      },
    },
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("TerminalTray interactive prompt banner, approval bar, and job contract", () => {
  it("renders auth controls while waitingInput and forwards the exact promptId on continue", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onSubmitInput = vi.fn(async () => undefined);
    const waitingJob: JobSnapshot = {
      id: "job-drive",
      kind: "colabUp",
      label: "Start Colab session 'comfy-14'",
      status: "waitingInput",
      originPrincipalId: "owner",
      createdAt: "2026-12-08T13:40:00Z",
      startedAt: "2026-12-08T13:40:00Z",
      pendingPrompt: {
        promptId: "colab_drivemount_auth:7:1",
        kind: "colab_drivemount_auth",
        prompt: "Google Drive access confirmation needed.",
        url: "https://accounts.google.com/auth",
      },
      nextLogSeq: 2,
      lines: ["[colab] Opened the authorization page in your default browser.", "Press Enter after you have granted access..."],
      nextOffset: 2,
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN">
            <TooltipProvider>
              <TerminalTray
                mode="floating"
                job={waitingJob}
                reconnecting={false}
                missing={false}
                jobs={[]}
                onModeChange={() => undefined}
                onSelectJob={() => undefined}
                onCancel={() => undefined}
                onCopy={() => undefined}
                onSubmitInput={onSubmitInput}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      const text = container.textContent ?? "";
      expect(text).toContain("等待确认");
      expect(text).toContain("打开授权页面");
      expect(text).toContain("我已完成授权，继续");
      expect(text).toContain("停止");

      const continueBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("我已完成授权，继续"),
      );
      expect(continueBtn).toBeDefined();
      await act(async () => {
        continueBtn?.click();
      });
      expect(onSubmitInput).toHaveBeenCalledWith("job-drive", "\n", "colab_drivemount_auth:7:1");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("renders inline approval bar when status is awaitingApproval and invokes onApprove", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onApprove = vi.fn(async () => undefined);
    const pendingJob: JobSnapshot = {
      id: "job-approve",
      kind: "colabTrain",
      label: "Colab train demo",
      status: "awaitingApproval",
      originPrincipalId: "agent-1",
      createdAt: "2026-12-08T14:00:00Z",
      nextLogSeq: 0,
      lines: [],
      nextOffset: 0,
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN">
            <TooltipProvider>
              <TerminalTray
                mode="floating"
                job={pendingJob}
                reconnecting={false}
                missing={false}
                jobs={[]}
                onModeChange={() => undefined}
                onSelectJob={() => undefined}
                onCancel={() => undefined}
                onApprove={onApprove}
                onCopy={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });

      const approveBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("批准执行"),
      );
      const rejectBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("拒绝"),
      );
      expect(approveBtn).toBeDefined();
      expect(rejectBtn).toBeDefined();

      await act(async () => {
        approveBtn?.click();
      });
      expect(onApprove).toHaveBeenCalledWith("job-approve", true);

      await act(async () => {
        rejectBtn?.click();
      });
      expect(onApprove).toHaveBeenCalledWith("job-approve", false, "Rejected in terminal");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("preserves pendingPrompt in withJobLogs and requests incremental job logs via since", async () => {
    const snap = withJobLogs({
      id: "job-drive",
      kind: "colabUp",
      label: "Start Colab session 'comfy-14'",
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
    expect(snap.pendingPrompt?.url).toBe("https://accounts.google.com/auth");

    const jobMeta = {
      id: "job-drive",
      kind: "colabUp" as const,
      label: "Start Colab session 'comfy-14'",
      status: "running" as const,
      originPrincipalId: "owner",
      createdAt: "2026-12-08T13:40:00Z",
      nextLogSeq: 4,
    };
    httpMocks.getJob.mockResolvedValueOnce(jobMeta);
    httpMocks.getJobLogs.mockResolvedValueOnce([
      { jobId: "job-drive", seq: 1, timestamp: "2026-12-08T13:40:01Z", level: "info", message: "first" },
      { jobId: "job-drive", seq: 2, timestamp: "2026-12-08T13:40:02Z", level: "info", message: "second" },
    ]);
    const initial = await fetchJobSnapshot("job-drive", 0);
    expect(httpMocks.getJobLogs).toHaveBeenCalledWith("job-drive", 0, undefined);
    expect(initial.lines).toEqual(["first", "second"]);
    expect(initial.nextOffset).toBe(2);

    httpMocks.getJob.mockResolvedValueOnce(jobMeta);
    httpMocks.getJobLogs.mockResolvedValueOnce([
      { jobId: "job-drive", seq: 3, timestamp: "2026-12-08T13:40:03Z", level: "info", message: "third" },
    ]);
    const delta = await fetchJobSnapshot("job-drive", initial.nextOffset);
    expect(httpMocks.getJobLogs).toHaveBeenCalledWith("job-drive", 3, undefined);
    expect(delta.lines).toEqual(["third"]);
    expect(delta.nextOffset).toBe(3);
  });

  it("renders live LoRA tagging progress bar with backend badge and counters", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const tagJob: JobSnapshot = {
      id: "job-tag",
      kind: "loraTag",
      label: "LoRA auto-tag: demo",
      status: "running",
      originPrincipalId: "owner",
      createdAt: "2026-12-10T00:00:00Z",
      startedAt: "2026-12-10T00:00:00Z",
      progress: {
        kind: "loraTag",
        current: 12,
        total: 38,
        newlyTagged: 10,
        cachedHits: 2,
        failed: 0,
        backend: "cloud",
      },
      nextLogSeq: 1,
      lines: ["Colab vision ('comfy-l4'): uploading 36 image(s)..."],
      nextOffset: 1,
    };

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <I18nProvider locale="zh-CN">
            <TooltipProvider>
              <TerminalTray
                mode="floating"
                job={tagJob}
                reconnecting={false}
                missing={false}
                jobs={[tagJob]}
                onModeChange={() => undefined}
                onSelectJob={() => undefined}
                onCancel={() => undefined}
                onCopy={() => undefined}
              />
            </TooltipProvider>
          </I18nProvider>,
        );
      });
      const text = container.textContent ?? "";
      expect(text).toContain("云端 GPU");
      expect(text).toContain("自动打标 12/38");
      expect(text).toContain("新增 10 · 缓存 2 · 失败 0");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
