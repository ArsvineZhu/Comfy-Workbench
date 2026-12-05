// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ApiError, formatErrorNotice } from "@/api/http";

const copyTextSpy = vi.fn(async (_text: string) => undefined);

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    copyText: (text: string) => copyTextSpy(text),
  };
});

import { ErrorDetailDialog } from "./ErrorDetailDialog";

function ErrorToastHarness({ message, detail }: { message: string; detail?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div role="alert">
        <button type="button" onClick={() => setOpen(true)}>
          {message}
        </button>
        <button type="button" onClick={() => setOpen(true)}>
          查看详情
        </button>
      </div>
      <ErrorDetailDialog open={open} onOpenChange={setOpen} message={message} detail={detail} />
    </div>
  );
}

describe("ErrorDetailDialog", () => {
  it("opens full ComfyUI prompt_outputs_failed_validation node errors and copies full text", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    copyTextSpy.mockClear();

    const apiErr = new ApiError("工作流校验失败: prompt_outputs_failed_validation", {
      status: 400,
      code: "COMFY_PROMPT_INVALID",
      details: {
        nodeErrors: [
          {
            nodeId: "14",
            classType: "LoadImage",
            inputName: "image",
            message: "Value not in list",
            details: "image: 'studio/pose_ref.png' not in list",
          },
        ],
        rawDetail: JSON.stringify({
          error: { type: "prompt_outputs_failed_validation" },
          node_errors: { "14": { class_type: "LoadImage" } },
        }),
      },
    });
    const notice = formatErrorNotice(apiErr);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<ErrorToastHarness message={notice.message} detail={notice.detail} />);
      });

      const detailBtn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("查看详情"),
      );
      expect(detailBtn).toBeDefined();

      await act(async () => {
        detailBtn?.click();
      });

      const bodyText = document.body.textContent ?? "";
      expect(bodyText).toContain("prompt_outputs_failed_validation");
      expect(bodyText).toContain("节点 14 (LoadImage)");
      expect(bodyText).toContain("studio/pose_ref.png");

      const copyBtn = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("复制完整信息"),
      );
      expect(copyBtn).toBeDefined();

      await act(async () => {
        copyBtn?.click();
      });

      expect(copyTextSpy).toHaveBeenCalledTimes(1);
      const copiedText = copyTextSpy.mock.calls[0]?.[0] ?? "";
      expect(copiedText).toContain("prompt_outputs_failed_validation");
      expect(copiedText).toContain("节点 14 (LoadImage)");
      expect(document.body.textContent).toContain("已复制");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
