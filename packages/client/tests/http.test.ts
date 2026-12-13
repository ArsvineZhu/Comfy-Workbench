import { describe, expect, it, vi } from "vitest";
import { GrantRequiredError, WorkbenchHttpError } from "../src/errors";
import { WorkbenchClient, buildRequestUrl } from "../src/http";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("buildRequestUrl", () => {
  it("appends defined query params without duplicating slashes", () => {
    expect(
      buildRequestUrl("http://127.0.0.1:8765", "api/runs", {
        limit: 20,
        active: true,
        q: undefined,
        cursor: null,
      }),
    ).toBe("http://127.0.0.1:8765/api/runs?limit=20&active=true");
  });
});

describe("WorkbenchClient", () => {
  it("sends Authorization Bearer header and never puts token in URL", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({ ok: true, version: "2.0.0", apiVersion: 2, pid: 1234 }),
    );
    const client = new WorkbenchClient({
      baseUrl: "http://127.0.0.1:9123/",
      getToken: () => "cw_ag_secret",
      fetch: mockFetch,
    });

    const res = await client.health();
    expect(res).toEqual({ ok: true, version: "2.0.0", apiVersion: 2, pid: 1234 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:9123/health");
    expect(String(url)).not.toContain("token=");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer cw_ag_secret");
    expect(init?.credentials).toBe("same-origin");
  });

  it("uses credentials: include when authenticating via browser cookie session", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ items: [] }));
    const client = new WorkbenchClient({
      baseUrl: "",
      fetch: mockFetch,
    });

    await client.get<{ items: unknown[] }>("/api/collections");

    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe("/api/collections");
    const headers = new Headers(init?.headers);
    expect(headers.has("Authorization")).toBe(false);
    expect(init?.credentials).toBe("include");
  });

  it("serializes JSON bodies and supports 204 No Content", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new WorkbenchClient({ baseUrl: "http://127.0.0.1:8765", fetch: mockFetch });

    const out = await client.post<void>("/api/jobs/j1/cancel", { reason: "user" });
    expect(out).toBeUndefined();

    const [, init] = mockFetch.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ reason: "user" }));
  });

  it("throws GrantRequiredError from unified Rust ApiError envelope", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(
        {
          code: "GRANT_REQUIRED",
          message: "Grant required for collection",
          retryable: false,
          details: { resourceKind: "collection", resourceId: "col-1", suggestedAccess: "propose" },
        },
        403,
      ),
    );
    const client = new WorkbenchClient({ baseUrl: "http://127.0.0.1:8765", fetch: mockFetch });

    await expect(client.get("/api/collections/col-1")).rejects.toBeInstanceOf(GrantRequiredError);
  });

  it("throws UPSTREAM_ERROR when 200 OK body is invalid JSON", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("not-json", { status: 200 }));
    const client = new WorkbenchClient({ baseUrl: "http://127.0.0.1:8765", fetch: mockFetch });

    await expect(client.get("/api/bad")).rejects.toMatchObject({
      name: "WorkbenchHttpError",
      code: "UPSTREAM_ERROR",
      status: 200,
    } satisfies Partial<WorkbenchHttpError>);
  });

  it("resolves baseUrl in ping() and returns false on network failure", async () => {
    const okFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ ok: true, version: "2.0.0", apiVersion: 2, pid: 42 }));
    const okClient = new WorkbenchClient({ baseUrl: async () => "http://127.0.0.1:9999", fetch: okFetch });
    expect(await okClient.ping()).toBe(true);
    expect(okFetch.mock.calls[0]?.[0]).toBe("http://127.0.0.1:9999/health");

    const failFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("ECONNREFUSED"));
    const failClient = new WorkbenchClient({ baseUrl: "http://127.0.0.1:9999", fetch: failFetch });
    expect(await failClient.ping()).toBe(false);
  });

  it("propagates x-trace-id on requests and preserves traceId + messageKey on errors", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: "VALIDATION_ERROR",
          message: "Invalid steps",
          messageKey: "error.validation.steps",
          retryable: false,
          traceId: "trace-server-99",
        }),
        {
          status: 422,
          headers: {
            "Content-Type": "application/json",
            "x-trace-id": "trace-server-99",
          },
        },
      ),
    );
    const client = new WorkbenchClient({ baseUrl: "http://127.0.0.1:8765", fetch: mockFetch });

    await expect(client.post("/api/workflows/compile", {})).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      messageKey: "error.validation.steps",
      traceId: "trace-server-99",
    } satisfies Partial<WorkbenchHttpError>);

    const headers = new Headers(mockFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("x-trace-id")).toBeTruthy();
  });

  it("handles data:, blob:, relative, same-origin, and cross-origin URLs safely in getBlob()", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Blob(["ok"])));
    const client = new WorkbenchClient({
      baseUrl: "http://127.0.0.1:8765",
      getToken: () => "owner-secret",
      fetch: mockFetch,
    });

    await client.getBlob("data:image/png;base64,AAAA");
    await client.getBlob("blob:http://127.0.0.1:5175/1234");
    await client.getBlob("/api/media/blob/abc");
    await client.getBlob("http://127.0.0.1:8765/api/media/blob/abc?sig=1");
    await client.getBlob("https://cdn.example.com/signed.png?sig=2");

    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(mockFetch.mock.calls[0]?.[0]).toBe("data:image/png;base64,AAAA");
    expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).has("Authorization")).toBe(false);

    expect(mockFetch.mock.calls[1]?.[0]).toBe("blob:http://127.0.0.1:5175/1234");
    expect(new Headers(mockFetch.mock.calls[1]?.[1]?.headers).has("Authorization")).toBe(false);

    expect(mockFetch.mock.calls[2]?.[0]).toBe("http://127.0.0.1:8765/api/media/blob/abc");
    expect(new Headers(mockFetch.mock.calls[2]?.[1]?.headers).get("Authorization")).toBe("Bearer owner-secret");
    expect(new Headers(mockFetch.mock.calls[2]?.[1]?.headers).get("x-trace-id")).toBeTruthy();

    expect(mockFetch.mock.calls[3]?.[0]).toBe("http://127.0.0.1:8765/api/media/blob/abc?sig=1");
    expect(new Headers(mockFetch.mock.calls[3]?.[1]?.headers).get("Authorization")).toBe("Bearer owner-secret");

    expect(mockFetch.mock.calls[4]?.[0]).toBe("https://cdn.example.com/signed.png?sig=2");
    expect(new Headers(mockFetch.mock.calls[4]?.[1]?.headers).has("Authorization")).toBe(false);
    expect(mockFetch.mock.calls[4]?.[1]?.credentials).toBe("omit");
  });

  it("never attaches Authorization or credentials: include for protocol-relative URLs in getBlob()", async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Blob(["ok"])));
    const tokenClient = new WorkbenchClient({
      baseUrl: "http://127.0.0.1:8765",
      getToken: () => "owner-secret",
      fetch: mockFetch,
    });
    const cookieClient = new WorkbenchClient({
      baseUrl: "",
      fetch: mockFetch,
    });

    await tokenClient.getBlob("//evil.example/secret");
    await cookieClient.getBlob("//evil.example/secret");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const call of mockFetch.mock.calls) {
      expect(new Headers(call[1]?.headers).has("Authorization")).toBe(false);
      expect(call[1]?.credentials).toBe("omit");
    }
  });
});
