// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, GrantRequiredError, formatErrorNotice, request, resolveBackendUrl } from "./http";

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

  it("parses v2 ApiError envelopes and GrantRequiredError cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ code: "NOT_FOUND", message: "missing asset", retryable: false }),
          { status: 404 },
        ),
      ),
    );

    await expect(request("/api/missing")).rejects.toMatchObject({
      name: "ApiError",
      message: "missing asset",
      code: "NOT_FOUND",
      status: 404,
    });
    await expect(request("/api/missing")).rejects.toBeInstanceOf(ApiError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            code: "GRANT_REQUIRED",
            message: "Explicit grant required",
            retryable: false,
            details: {
              kind: "grantRequired",
              resourceKind: "collection",
              resourceId: "col-1",
              suggestedAccess: "read",
            },
          }),
          { status: 403 },
        ),
      ),
    );

    await expect(request("/api/studio/collections/col-1")).rejects.toBeInstanceOf(GrantRequiredError);
  });

  it("resolves backend URLs without ever appending ?token= query parameters", () => {
    expect(resolveBackendUrl("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(resolveBackendUrl("/api/media/blob/abc?exp=1&sig=xyz")).toBe(
      "/api/media/blob/abc?exp=1&sig=xyz",
    );
    expect(resolveBackendUrl("/api/events")).not.toContain("token=");
  });

  it("formats typed ApiErrorDetails into readable ErrorNotice", () => {
    const err = new ApiError("ComfyUI 拒绝提交工作流", {
      code: "COMFY_VALIDATION_ERROR",
      status: 400,
      details: {
        kind: "comfyNodeErrors",
        nodeErrors: [
          {
            nodeId: "14",
            classType: "LoadImage",
            message: "Value not in list",
            details: "image: 'studio/missing.png' not in list",
          },
        ],
      },
    });

    const notice = formatErrorNotice(err);
    expect(notice.message).toBe("ComfyUI 拒绝提交工作流");
    expect(notice.detail).toContain("节点 14 (LoadImage)");
    expect(notice.detail).toContain("Value not in list");
    expect(notice.detail).toContain("image: 'studio/missing.png' not in list");

    const modeErr = new ApiError("模式冲突", {
      code: "WORKFLOW_MODE_ERROR",
      status: 400,
      details: {
        kind: "workflowModeError",
        modeErrorCode: "CONTROLNET_MISSING_IMAGE",
        field: "pose_image",
      },
    });
    const modeNotice = formatErrorNotice(modeErr);
    expect(modeNotice.detail).toContain("CONTROLNET_MISSING_IMAGE");
    expect(modeNotice.detail).toContain("pose_image");
  });
});
