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
    fetch: (input, init) => fetchSpy(input, init),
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
            version: "2.0.0",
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

  it("covers UI-parity routes for fonts, studio media, vision workspace, compute preflight, and LoRA training", async () => {
    const { api, calls } = createSpyClient({
      token: "owner-secret",
      handler: () => jsonResponse({ ok: true }),
    });
    const sha = "b".repeat(64);

    await api.system.listFonts();
    await api.workflows.exportCollections(["p1"], ["c1"]);
    await api.workflows.importCollections(
      { kind: "comfy-workbench-bundle", schemaVersion: 2, presets: [], collections: [] },
      "copy",
    );
    await api.generation.listRunsDetail(50);
    await api.generation.deleteRun("run-9");
    await api.generation.listBatches();
    await api.generation.getCurrentBatch();
    await api.generation.resumeBatch("bat-1");
    await api.dictionary.getCustomTags();
    await api.dictionary.addWhitelistTag({ tag: "custom_tag", category: "general", translation: "自定义" });
    await api.studioIntelligence.getLlmSettings();
    await api.studioIntelligence.saveLlmSettings({ enabled: true, model: "gpt-4o-mini" });
    await api.studioIntelligence.testLlmConnection();
    await api.studioIntelligence.sceneToTags({ description: "night rain", includeSensitive: false, useLlm: false });
    await api.studioMedia.listImages({ scope: "output", limit: 30, refresh: true });
    await api.studioMedia.getMetadata({ scope: "output", path: "a.png", sha256: sha });
    await api.studioMedia.deleteFile({ sha256: sha });
    await api.studioMedia.addToVision({ sha256: sha });
    await api.studioMedia.listModels({ kind: "lora", q: "hero" });
    await api.assets.getSignedUrls(sha);
    await api.vision.listWorkspace();
    await api.vision.addToWorkspace(sha);
    await api.vision.removeFromWorkspace(sha);
    await api.vision.extractCharacterColors(sha, true);
    await api.vision.detectWatermarks(sha);
    await api.vision.dismissWatermarkSuggestions(sha);
    await api.vision.checkNsfw([sha]);
    await api.compute.preflight();
    await api.compute.createSshKey();
    await api.compute.syncLocal();
    await api.compute.colabFetchModels({ verify: true });
    await api.compute.colabSync({ restart: false });
    await api.compute.colabShare({});
    await api.compute.colabStop({ session: "comfy-l4" });
    await api.training.listBaseModels();
    await api.training.patchProject("style_v1", { triggerWord: "style_v1" });
    await api.training.deleteItems("style_v1", [sha]);
    await api.training.batchTags("style_v1", { sha256s: [sha], addTags: ["1girl"] });
    await api.training.tagProject("style_v1", { force: false, preferCloud: false });
    await api.training.planProject("style_v1", { preset: "locon", targetSteps: 1600 });
    await api.training.watermarkScan("style_v1");
    await api.training.calibrateProject("style_v1");
    await api.training.getColabReadiness("style_v1");
    await api.training.colabAction("style_v1", "auto-train", { gpu: "T4" });

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/system/fonts",
      "POST /api/studio/collections/export",
      "POST /api/studio/collections/import",
      "GET /api/runs",
      "DELETE /api/runs/run-9",
      "GET /api/batches",
      "GET /api/batches/current",
      "POST /api/batches/bat-1/resume",
      "GET /api/dictionary/custom-tags",
      "POST /api/dictionary/whitelist",
      "GET /api/studio/intelligence/llm-settings",
      "PUT /api/studio/intelligence/llm-settings",
      "POST /api/studio/intelligence/llm-settings/test",
      "POST /api/studio/intelligence/scene-to-tags",
      "GET /api/studio/media/images",
      "GET /api/studio/media/metadata",
      "DELETE /api/studio/media/file",
      "POST /api/studio/media/vision",
      "GET /api/studio/media/models",
      `GET /api/assets/${sha}/signed-urls`,
      "GET /api/vision/workspace",
      "POST /api/vision/workspace",
      `DELETE /api/vision/workspace/${sha}`,
      `POST /api/vision/character-colors/${sha}`,
      `POST /api/vision/watermarks/${sha}/detect`,
      `DELETE /api/vision/watermarks/${sha}/suggestions`,
      "POST /api/vision/nsfw/check",
      "GET /api/compute/preflight",
      "POST /api/compute/ssh-key",
      "POST /api/compute/local/sync",
      "POST /api/compute/colab/fetch-models",
      "POST /api/compute/colab/sync",
      "POST /api/compute/colab/share",
      "POST /api/compute/colab/stop",
      "GET /api/lora/base-models",
      "PATCH /api/lora/projects/style_v1",
      "POST /api/lora/projects/style_v1/delete-items",
      "POST /api/lora/projects/style_v1/batch-tags",
      "POST /api/lora/projects/style_v1/tag",
      "POST /api/lora/projects/style_v1/plan",
      "POST /api/lora/projects/style_v1/watermark-scan",
      "POST /api/lora/projects/style_v1/calibration",
      "GET /api/lora/projects/style_v1/colab/readiness",
      "POST /api/lora/projects/style_v1/colab/auto-train",
    ]);
    expect(new URL(calls[3]!.url).searchParams.get("detail")).toBe("true");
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
