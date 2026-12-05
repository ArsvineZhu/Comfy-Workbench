// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, appendAuthToken, formatErrorNotice, request, resolveBackendUrl } from "./http";

describe("http transport", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem("comfy_studio_token", "secret-tok");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("attaches Bearer token and JSON Content-Type headers on request()", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer secret-tok");
      expect(headers.get("Content-Type")).toBe("application/json");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await request<{ ok: boolean }>("/api/test", {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
    });
    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("extracts message, error, or detail into ApiError on HTTP failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ detail: "not found", code: "MISSING" }), { status: 404 })),
    );

    await expect(request("/api/missing")).rejects.toMatchObject({
      name: "ApiError",
      message: "not found",
      code: "MISSING",
      status: 404,
    });
    await expect(request("/api/missing")).rejects.toBeInstanceOf(ApiError);
  });

  it("appends auth token only to /api/ URLs once", () => {
    expect(appendAuthToken("/api/assets/abc/image")).toBe("/api/assets/abc/image?token=secret-tok");
    expect(appendAuthToken("/api/assets/abc/thumb?w=160")).toBe("/api/assets/abc/thumb?w=160&token=secret-tok");
    expect(appendAuthToken("/api/assets/abc/image?token=existing")).toBe("/api/assets/abc/image?token=existing");
    expect(resolveBackendUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(resolveBackendUrl("/api/studio/events")).toBe("/api/studio/events?token=secret-tok");
  });

  it("formats ApiError nodeErrors and rawDetail into readable ErrorNotice", () => {
    const err = new ApiError("ComfyUI 拒绝提交工作流", {
      code: "COMFY_VALIDATION_ERROR",
      status: 400,
      details: {
        nodeErrors: [
          {
            nodeId: "14",
            classType: "LoadImage",
            inputName: "image",
            message: "Value not in list",
            details: "'studio/missing.png' not in list",
          },
        ],
        rawDetail: JSON.stringify({
          error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation" },
        }),
      },
    });

    const notice = formatErrorNotice(err);
    expect(notice.message).toBe("ComfyUI 拒绝提交工作流");
    expect(notice.detail).toContain("节点 14 (LoadImage)");
    expect(notice.detail).toContain("Value not in list");
    expect(notice.detail).toContain("image: 'studio/missing.png' not in list");
    expect(notice.detail).toContain("prompt_outputs_failed_validation");
  });

  it("populates detail for long plain messages and omits it for short ones", () => {
    expect(formatErrorNotice(new Error("短错误"))).toEqual({ message: "短错误" });
    const longMsg = "A".repeat(96);
    expect(formatErrorNotice(new Error(longMsg))).toEqual({ message: longMsg, detail: longMsg });
  });
});
