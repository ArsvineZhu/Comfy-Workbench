// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type JobSnapshot, systemApi, withJobLogs } from "@/api/system";
import { TooltipProvider } from "@/components/ui/tooltip";
import { I18nProvider } from "@/i18n";
import { TerminalTray } from "./TerminalTray";

const httpMocks = vi.hoisted(() => ({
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

  it("preserves pendingPrompt in withJobLogs and sends exact promptId in sendJobInput", async () => {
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

    httpMocks.submitJobInput.mockResolvedValueOnce({
      id: "job-drive",
      kind: "colabUp",
      label: "Start Colab session 'comfy-14'",
      status: "running",
      originPrincipalId: "owner",
      createdAt: "2026-12-08T13:40:00Z",
      nextLogSeq: 2,
    });
    const updated = await systemApi.sendJobInput("job-drive", "\n", "colab_drivemount_auth:7:1");
    expect(httpMocks.submitJobInput).toHaveBeenCalledWith("job-drive", {
      promptId: "colab_drivemount_auth:7:1",
      reply: "\n",
      cancelled: false,
    });
    expect(updated.status).toBe("running");
    expect(updated.pendingPrompt).toBeUndefined();
  });
});
