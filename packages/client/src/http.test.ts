import { describe, expect, it, vi } from "vitest";
import { GrantRequiredError, WorkbenchHttpError } from "./errors";
import { WorkbenchClient, buildRequestUrl } from "./http";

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
      jsonResponse({ ok: true, version: "2.0.0-alpha.0", apiVersion: 2, pid: 1234 }),
    );
    const client = new WorkbenchClient({
      baseUrl: "http://127.0.0.1:9123/",
      getToken: () => "cw_ag_secret",
      fetch: mockFetch,
    });

    const res = await client.health();
    expect(res).toEqual({ ok: true, version: "2.0.0-alpha.0", apiVersion: 2, pid: 1234 });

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
});
