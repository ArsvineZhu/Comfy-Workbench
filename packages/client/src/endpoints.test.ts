import { describe, expect, it, vi } from "vitest";
import {
  GrantRequiredError,
  WorkbenchClient,
  createWorkbenchApi,
} from "./index";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createSpyClient(options: { token?: string | null; handler: (url: string, init?: RequestInit) => Response }) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: BodyInit | null | undefined; credentials: RequestCredentials | undefined }> = [];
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
    fetch: fetchSpy as unknown as typeof globalThis.fetch,
  });
  return { client, api: createWorkbenchApi(client), calls };
}

describe("@comfy-workbench/client typed domain endpoints", () => {
  it("routes system, settings, and auth endpoints with Bearer headers and zero ?token= query params", async () => {
    const { api, calls } = createSpyClient({
      token: "cw_ag_test_secret_token",
      handler: (url) => {
        if (url.endsWith("/api/system/info")) {
          return jsonResponse({
            version: "2.0.0-alpha.0",
            apiVersion: 2,
            principal: { kind: "owner" },
            dictionaryRevision: "rev-1",
            dictionaryEntryCount: 155125,
          });
        }
        if (url.endsWith("/api/settings/schema")) {
          return jsonResponse({ categories: {} });
        }
        if (url.endsWith("/api/settings")) {
          return jsonResponse({ theme: "dark" });
        }
        if (url.endsWith("/api/auth/tokens")) {
          return jsonResponse({
            token: "cw_ag_minted",
            summary: {
              id: "tok-1",
              name: "reviewer",
              capabilities: ["metaRead"],
              createdAt: "2026-01-01T00:00:00Z",
            },
          });
        }
        return jsonResponse({ ok: true });
      },
    });

    const info = await api.system.info();
    expect(info.dictionaryEntryCount).toBe(155125);
    await api.system.getSettingsSchema();
    const updated = await api.system.updateSettings({ theme: "dark" });
    expect(updated.theme).toBe("dark");
    const minted = await api.auth.mintToken({
      name: "reviewer",
      capabilities: ["metaRead"],
    });
    expect(minted.token).toBe("cw_ag_minted");
    await api.auth.revokeToken("tok-1");
    await api.auth.revokeAllTokens();

    for (const call of calls) {
      expect(call.url).not.toContain("token=");
      expect(call.headers.get("Authorization")).toBe("Bearer cw_ag_test_secret_token");
      expect(call.credentials).toBe("same-origin");
    }
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/system/info",
      "GET /api/settings/schema",
      "PUT /api/settings",
      "POST /api/auth/tokens",
      "DELETE /api/auth/tokens/tok-1",
      "POST /api/auth/tokens/revoke-all",
    ]);
  });

  it("uses cookie credentials when no bearer token is configured", async () => {
    const { api, calls } = createSpyClient({
      handler: () =>
        jsonResponse({
          authenticated: true,
          principal: { kind: "owner" },
        }),
    });

    const res = await api.auth.loginSession({ token: "owner-token" });
    expect(res.authenticated).toBe(true);
    expect(calls[0]?.credentials).toBe("include");
    expect(calls[0]?.headers.get("Authorization")).toBeNull();
  });

  it("covers dictionary, workflows, generation, assets, vision, models, compute, training, and jobs paths", async () => {
    const { api, calls } = createSpyClient({
      token: "owner-secret",
      handler: () => jsonResponse({ ok: true }),
    });

    await api.dictionary.search({ q: "1girl", limit: 10, category: "general" });
    await api.dictionary.lookup(["1girl", "long_hair"]);
    await api.dictionary.lint("1girl, solo");
    await api.workflows.listWorkflows();
    await api.workflows.getWorkflowSchema("NoobAI-VPred-V1");
    await api.workflows.compileWorkflow("NoobAI-VPred-V1", {
      positive: "1girl",
      negative: "lowres",
      overrides: {},
      randomSeed: true,
    });
    await api.workflows.compileScene("col-1", "scene-1");
    await api.generation.listRuns(25);
    await api.generation.cancelBatch("batch-1");
    await api.assets.importAsset(new Uint8Array([1, 2, 3]), "image/png");
    await api.assets.updateAssetTag("a".repeat(64), { tag: "twintails", state: "added" });
    await api.vision.analyze({
      sha256: "a".repeat(64),
      tag: true,
      palette: false,
      characterColors: false,
      watermarks: false,
      useSubjectMask: false,
      preferCloud: false,
    });
    await api.vision.enqueueNsfwScan(["a".repeat(64)]);
    await api.models.listModels();
    await api.models.verifyModel("pixai_onnx");
    await api.models.downloadModel("pixai_onnx");
    await api.compute.setActiveInstance("http://127.0.0.1:8188");
    await api.compute.colabUp("T4");
    await api.training.listProjects();
    await api.training.auditProject("style_v1");
    await api.training.trainProject("style_v1");
    await api.jobs.listJobs(15);
    await api.jobs.approveJob("job-1", true);
    await api.jobs.submitJobInput("job-1", {
      promptId: "p-1",
      reply: "y",
      cancelled: false,
    });

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/dictionary/search",
      "POST /api/dictionary/lookup",
      "POST /api/dictionary/lint",
      "GET /api/workflows",
      "GET /api/workflows/NoobAI-VPred-V1/schema",
      "POST /api/workflows/NoobAI-VPred-V1/compile",
      "POST /api/studio/collections/col-1/scenes/scene-1/compile",
      "GET /api/runs",
      "POST /api/batches/batch-1/cancel",
      "POST /api/assets/import",
      `PUT /api/assets/${"a".repeat(64)}/tags`,
      "POST /api/vision/analyze",
      "POST /api/vision/nsfw-scan",
      "GET /api/models",
      "POST /api/models/pixai_onnx/verify",
      "POST /api/models/pixai_onnx/download",
      "PUT /api/compute/active",
      "POST /api/compute/colab/up",
      "GET /api/lora/projects",
      "POST /api/lora/projects/style_v1/audit",
      "POST /api/lora/projects/style_v1/train",
      "GET /api/jobs",
      "POST /api/jobs/job-1/approve",
      "POST /api/jobs/job-1/input",
    ]);
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("1girl");
    expect(calls[9]!.headers.get("Content-Type")).toBe("image/png");
  });

  it("throws structured GrantRequiredError on 403 GRANT_REQUIRED responses", async () => {
    const { api } = createSpyClient({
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

    await expect(api.workflows.getCollection("col-42")).rejects.toBeInstanceOf(GrantRequiredError);
    try {
      await api.workflows.getCollection("col-42");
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
  });
});
