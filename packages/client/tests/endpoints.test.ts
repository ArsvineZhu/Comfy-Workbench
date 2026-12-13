import { describe, expect, it, vi } from "vitest";
import {
  GrantRequiredError,
  WorkbenchClient,
  WorkbenchHttpError,
  createWorkbenchApi,
} from "../src/index";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createSpyClient(options: {
  token?: string | null;
  handler: (url: string, init?: RequestInit) => Response;
}) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Headers;
    body: BodyInit | null | undefined;
    credentials: RequestCredentials | undefined;
  }> = [];
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body,
      credentials: init?.credentials,
    });
    return options.handler(url, init);
  });
  const client = new WorkbenchClient({
    baseUrl: "http://127.0.0.1:8765",
    getToken: options.token === undefined ? undefined : () => options.token,
    fetch: (input, init) => fetchSpy(input, init),
  });
  return { client, api: createWorkbenchApi(client), calls };
}

describe("@comfy-workbench/client transport & error contracts", () => {
  it("sends Bearer auth without ?token= query params and uses cookie credentials when tokenless", async () => {
    const authed = createSpyClient({
      token: "cw_ag_test_secret_token",
      handler: () => jsonResponse({ ok: true }),
    });
    await authed.api.system.info();
    await authed.api.assets.importAsset(new Uint8Array([1, 2, 3]), "image/png");
    for (const call of authed.calls) {
      expect(call.url).not.toContain("token=");
      expect(call.headers.get("Authorization")).toBe("Bearer cw_ag_test_secret_token");
      expect(call.credentials).toBe("same-origin");
    }
    expect(authed.calls[1]?.headers.get("Content-Type")).toBe("image/png");

    const cookie = createSpyClient({
      handler: () =>
        jsonResponse({
          authenticated: true,
          principal: { kind: "owner" },
        }),
    });
    const session = await cookie.api.auth.loginSession({ token: "owner-token" });
    expect(session.authenticated).toBe(true);
    expect(cookie.calls[0]?.credentials).toBe("include");
    expect(cookie.calls[0]?.headers.get("Authorization")).toBeNull();
  });

  it("supports incremental job logs, batch LoRA item upsert, and omits dead refresh query params", async () => {
    const { api, calls } = createSpyClient({
      token: "owner-secret",
      handler: () => jsonResponse({ ok: true }),
    });
    const controller = new AbortController();
    await api.jobs.getJobLogs("job-1", controller.signal);
    await api.jobs.getJobLogs("job-1", 42, controller.signal);
    await api.training.batchUpsertItems("style_v1", {
      items: [{ sha256: "a".repeat(64), groupFolder: "portraits" }],
    });
    await api.compute.listInstances(true);
    await api.studioMedia.listImages({ scope: "output", refresh: true });

    expect(new URL(calls[0]!.url).searchParams.get("since")).toBeNull();
    expect(new URL(calls[1]!.url).searchParams.get("since")).toBe("42");
    expect(calls[2]?.method).toBe("POST");
    expect(new URL(calls[2]!.url).pathname).toBe("/api/lora/projects/style_v1/items/batch");
    expect(new URL(calls[3]!.url).searchParams.has("refresh")).toBe(false);
    expect(new URL(calls[4]!.url).searchParams.has("refresh")).toBe(false);
  });

  it("normalizes GrantRequiredError and non-JSON HTTP errors", async () => {
    const grantClient = createSpyClient({
      token: "cw_ag_ungranted",
      handler: () =>
        jsonResponse(
          {
            code: "GRANT_REQUIRED",
            message: "Explicit grant required for collection col-42",
            retryable: false,
            details: {
              resourceKind: "collection",
              resourceId: "col-42",
              suggestedAccess: "read",
            },
          },
          403,
        ),
    });

    try {
      await grantClient.api.workflows.getCollection("col-42");
      expect.unreachable("expected GrantRequiredError");
    } catch (err) {
      expect(err).toBeInstanceOf(GrantRequiredError);
      const grantErr = err as GrantRequiredError;
      expect(grantErr.status).toBe(403);
      expect(grantErr.grant).toEqual({
        resourceKind: "collection",
        resourceId: "col-42",
        suggestedAccess: "read",
      });
    }

    const upstream = createSpyClient({
      token: "owner-secret",
      handler: () => new Response("gateway timeout", { status: 502 }),
    });
    await expect(upstream.api.system.info()).rejects.toMatchObject({
      name: "WorkbenchHttpError",
      status: 502,
      code: "UPSTREAM_ERROR",
    } satisfies Partial<WorkbenchHttpError>);
  });
});
