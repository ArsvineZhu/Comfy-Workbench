import * as fs from "node:fs";
import * as path from "node:path";
import { McpHttpClient, McpStdioClient, extractToolJson, runWorkbenchCli } from "../src/cli_mcp.ts";
import { expect, test } from "../src/fixtures.ts";

const ALL_27_MCP_TOOLS = [
  "workbench_health",
  "dictionary_search",
  "dictionary_lookup",
  "dictionary_lint",
  "workflows_list",
  "workflow_schema",
  "models_inventory",
  "collections_list",
  "collection_get",
  "scene_compile_prompt",
  "proposal_create",
  "proposals_list",
  "runs_list",
  "run_get",
  "generation_submit",
  "asset_get",
  "asset_effective_tags",
  "vision_analyze",
  "lora_projects_list",
  "lora_project_get",
  "lora_dataset_audit",
  "lora_propose_caption",
  "lora_start_training",
  "compute_instances_list",
  "compute_status",
  "jobs_list",
  "job_get",
] as const;

interface SignedAssetDto {
  sha256: string;
  imageUrl?: string | null;
  thumbUrl?: string | null;
  maskUrl?: string | null;
}

interface CollectionDto {
  id: string;
  title: string;
  activeSceneId: string;
}

test.describe("07 Agent Security, Grants/MediaPolicy, Proposals, All 11 CLI Subcommands & MCP", () => {
  test("enforces default-deny, ?token= rejection, MediaPolicy redaction, ProposalDiffBanner & AgentAccessPopover approval", async ({
    harness,
    authedPage,
  }) => {
    await harness.updateSimState({
      authenticated: true,
      driveMounted: true,
      sessions: [
        {
          name: "comfy-l4",
          endpoint: "m-e2e-comfy-l4",
          hardware: "L4",
          shape: "STANDARD",
          variant: "GPU",
          isTracked: true,
        },
      ],
    });

    // 1. Mint scoped agent token through Settings -> "Agent 访问" UI
    await authedPage.getByRole("button", { name: "设置", exact: true }).click();
    const prefsDialog = authedPage.getByRole("dialog");
    await prefsDialog.getByRole("button", { name: "Agent 访问" }).click();

    await prefsDialog.getByLabel("令牌名称").fill("e2e-ui-agent");
    for (const cap of ["assetRead", "loraRead", "loraWrite", "computeRead", "computeControl"]) {
      const capBtn = prefsDialog.getByRole("button", { name: cap, exact: true });
      if ((await capBtn.getAttribute("aria-pressed")) !== "true") {
        await capBtn.click();
      }
    }
    await prefsDialog.getByRole("button", { name: "签发令牌" }).click();

    const secretCode = prefsDialog.locator("code.agent-prefs__code").first();
    await expect(secretCode).toContainText(/^cw_ag_/, { timeout: 10_000 });
    const agentSecret = ((await secretCode.textContent()) ?? "").trim();
    await prefsDialog.getByRole("button", { name: "我已复制" }).click();
    await authedPage.keyboard.press("Escape");
    await expect(prefsDialog).toBeHidden();

    const tokens = await harness.apiJson<Array<{ id: string; name: string }>>("/api/auth/tokens");
    const agentTokenId = tokens.find((t) => t.name === "e2e-ui-agent")?.id ?? "";
    expect(agentTokenId).toBeTruthy();

    // 2. Import safe + NSFW assets and scan via PixAI NSFW worker
    const safeAsset = await harness.createTempPngFile("sec_safe.png", { rgba: [60, 180, 120, 255] });
    const nsfwAsset = await harness.createTempPngFile("sec_nsfw.png", { rgba: [230, 60, 90, 255], nsfw: true });

    const [safeImp, nsfwImp] = await Promise.all([
      harness.api("/api/assets/import", {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array(safeAsset.bytes),
      }),
      harness.api("/api/assets/import", {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array(nsfwAsset.bytes),
      }),
    ]);
    expect(safeImp.status).toBe(200);
    expect(nsfwImp.status).toBe(200);

    const scanJob = await harness.apiJson<{ id: string }>("/api/vision/nsfw-scan", {
      jsonBody: { sha256s: [safeAsset.sha256, nsfwAsset.sha256] },
    });
    await expect
      .poll(async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${scanJob.id}`)).status, {
        timeout: 15_000,
      })
      .toBe("succeeded");

    // 3. Default-deny 403 & forbidden ?token= query param rejection (401)
    const collections = await harness.apiJson<CollectionDto[]>("/api/studio/collections");
    const colId = collections[0]!.id;

    const deniedCol = await harness.api(`/api/studio/collections/${colId}`, { token: agentSecret });
    expect(deniedCol.status).toBe(403);
    const deniedAsset = await harness.api(`/api/assets/${safeAsset.sha256}`, { token: agentSecret });
    expect(deniedAsset.status).toBe(403);
    const queryTokApi = await harness.api(`/api/studio/collections?token=${agentSecret}`, { token: null });
    expect(queryTokApi.status).toBe(401);
    const queryTokMedia = await harness.api(`/api/media/blob/${safeAsset.sha256}?token=${agentSecret}`, { token: null });
    expect(queryTokMedia.status).toBe(401);

    // 4. MediaPolicy enforcement: metadataOnly -> safeImagesOnly -> includeNsfw
    const gSafeMeta = await harness.apiJson<{ id: string }>("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "asset",
        resourceId: safeAsset.sha256,
        accessLevel: "read",
        mediaPolicy: "metadataOnly",
      },
    });
    const safeMetaList = await harness.apiJson<SignedAssetDto[]>("/api/assets", { token: agentSecret });
    const safeMetaEntry = safeMetaList.find((a) => a.sha256 === safeAsset.sha256);
    expect(safeMetaEntry).toBeTruthy();
    expect(safeMetaEntry?.imageUrl ?? null).toBeNull();
    const safeMetaSigned = await harness.api(`/api/assets/${safeAsset.sha256}/signed-urls`, { token: agentSecret });
    expect(safeMetaSigned.status).toBe(403);
    await harness.apiJson(`/api/auth/grants/${gSafeMeta.id}`, { method: "DELETE" });

    await harness.apiJson("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "asset",
        resourceId: safeAsset.sha256,
        accessLevel: "read",
        mediaPolicy: "safeImagesOnly",
      },
    });
    const safeSignedResp = await harness.apiJson<{ blobUrl: string; thumbUrl: string }>(
      `/api/assets/${safeAsset.sha256}/signed-urls`,
      { token: agentSecret },
    );
    expect(safeSignedResp.blobUrl).toContain("/api/media/blob/");
    const safeMediaFetch = await fetch(`${harness.baseUrl}${safeSignedResp.blobUrl}`);
    expect(safeMediaFetch.status).toBe(200);
    expect(safeMediaFetch.headers.get("content-type")).toContain("image/png");

    const gNsfwSafeOnly = await harness.apiJson<{ id: string }>("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "asset",
        resourceId: nsfwAsset.sha256,
        accessLevel: "read",
        mediaPolicy: "safeImagesOnly",
      },
    });
    const nsfwBlockedList = await harness.apiJson<SignedAssetDto[]>("/api/assets", { token: agentSecret });
    expect(nsfwBlockedList.find((a) => a.sha256 === nsfwAsset.sha256)?.imageUrl ?? null).toBeNull();
    const nsfwBlockedUrls = await harness.api(`/api/assets/${nsfwAsset.sha256}/signed-urls`, { token: agentSecret });
    expect(nsfwBlockedUrls.status).toBe(403);
    const nsfwDetail = await harness.apiJson<{ redacted: boolean; mediaUrl?: string | null }>(
      `/api/assets/${nsfwAsset.sha256}`,
      { token: agentSecret },
    );
    expect(nsfwDetail.redacted).toBe(true);
    expect(nsfwDetail.mediaUrl ?? null).toBeNull();
    await harness.apiJson(`/api/auth/grants/${gNsfwSafeOnly.id}`, { method: "DELETE" });

    await harness.apiJson("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "asset",
        resourceId: nsfwAsset.sha256,
        accessLevel: "read",
        mediaPolicy: "includeNsfw",
      },
    });
    const nsfwAllowedResp = await harness.apiJson<{ blobUrl: string }>(
      `/api/assets/${nsfwAsset.sha256}/signed-urls`,
      { token: agentSecret },
    );
    expect(nsfwAllowedResp.blobUrl).toContain("/api/media/blob/");
    const nsfwMediaFetch = await fetch(`${harness.baseUrl}${nsfwAllowedResp.blobUrl}`);
    expect(nsfwMediaFetch.status).toBe(200);

    // 5. Grant collection propose + ProposalDiffBanner view diff -> apply -> Ctrl+Z undo
    const gCol = await harness.apiJson<{ id: string }>("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "collection",
        resourceId: colId,
        accessLevel: "propose",
        mediaPolicy: "safeImagesOnly",
      },
    });
    await harness.apiJson("/api/auth/proposals", {
      token: agentSecret,
      jsonBody: {
        resourceKind: "collection",
        resourceId: colId,
        summary: "Add sunrise atmosphere tag",
        patch: { addTags: ["sunrise"] },
      },
    });

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await expect(authedPage.getByText("Agent 提案")).toBeVisible({ timeout: 10_000 });
    await expect(authedPage.getByText("Add sunrise atmosphere tag")).toBeVisible();
    await authedPage.getByRole("button", { name: "查看变更" }).click();
    await expect(authedPage.locator("pre.proposal-banner__diff")).toContainText("sunrise");
    await authedPage.getByRole("button", { name: "应用提案" }).click();
    await expect(authedPage.getByRole("button", { name: /sunrise/ })).toBeVisible({ timeout: 10_000 });

    // Undo applied patch in Studio via toolbar Undo button
    await authedPage.getByRole("button", { name: "撤销" }).click();
    await expect(authedPage.getByRole("button", { name: /sunrise/ })).toHaveCount(0);

    // 6. Trigger AwaitingApproval job as Agent, approve in AgentAccessPopover UI
    const agentJob = await harness.apiJson<{ id: string; status: string }>("/api/compute/colab/up", {
      token: agentSecret,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    expect(agentJob.status).toBe("awaitingApproval");

    await authedPage.getByRole("button", { name: "Agent 访问控制" }).click();
    const agentPopover = authedPage.getByRole("dialog", { name: "Agent 访问控制" });
    await expect(agentPopover.getByText("待审批任务")).toBeVisible({ timeout: 10_000 });
    await expect(agentPopover.getByText("生效中的资源授权")).toBeVisible();
    await agentPopover.getByRole("button", { name: "批准" }).first().click();

    await expect
      .poll(async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${agentJob.id}`)).status, {
        timeout: 20_000,
      })
      .toBe("succeeded");

    await harness.apiJson("/api/compute/colab/stop", { method: "POST" });

    // 7. Revoke grant & token -> enforce immediate revocation
    await harness.apiJson(`/api/auth/grants/${gCol.id}`, { method: "DELETE" });
    const afterGrantRevoke = await harness.api(`/api/studio/collections/${colId}`, { token: agentSecret });
    expect(afterGrantRevoke.status).toBe(403);

    await harness.apiJson(`/api/auth/tokens/${agentTokenId}`, { method: "DELETE" });
    const afterTokenRevoke = await harness.api("/api/studio/collections", { token: agentSecret });
    expect(afterTokenRevoke.status).toBe(401);
  });

  test("exercises all 11 workbench CLI subcommands, legacy import-v1, and real HTTP + Stdio MCP across all 27 tools", async ({
    harness,
    authedPage,
  }) => {
    await expect(authedPage.getByRole("tab", { name: "Studio" })).toBeVisible();
    const cliEnv = harness.cliEnv();
    const cliJson = async <T = unknown>(args: string[], expectSuccess = true): Promise<T> => {
      const res = await runWorkbenchCli(harness.cliBin, ["--json", ...args], { env: cliEnv });
      if (expectSuccess && res.code !== 0) {
        throw new Error(`CLI failed (${args.join(" ")}): code=${res.code}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
      }
      return JSON.parse(res.stdout) as T;
    };

    // 1. Meta / Settings / Dict / Workflows / Compute Local CLI subcommands
    const healthOut = await cliJson<{ ok: boolean }>(["health"]);
    expect(healthOut.ok).toBe(true);

    const schemaOut = await cliJson<Record<string, unknown>>(["settings", "schema"]);
    expect(schemaOut).toBeTruthy();
    const setOut = await cliJson<{ showTagTranslations: string }>(["settings", "set", "showTagTranslations", "off"]);
    expect(setOut.showTagTranslations).toBe("off");
    const getOut = await cliJson<{ showTagTranslations: string }>(["settings", "get"]);
    expect(getOut.showTagTranslations).toBe("off");

    const dictSearch = await cliJson<{ entries: Array<{ tag: string }> }>(["dict", "search", "1girl"]);
    expect(dictSearch.entries.length).toBeGreaterThan(0);
    const dictLookup = await cliJson<{ items: Array<{ query: string }> }>(["dict", "lookup", "1girl", "solo"]);
    expect(dictLookup.items.length).toBe(2);
    const dictLint = await cliJson<unknown[]>(["dict", "lint", "1girl, solo"]);
    expect(Array.isArray(dictLint)).toBe(true);

    const wfList = await cliJson<Array<{ name: string }>>(["workflows", "list"]);
    expect(wfList.some((w) => w.name.includes("CunnyLite"))).toBe(true);
    const wfSchema = await cliJson<{ summary: { name: string }; controls: Array<{ key: string }> }>([
      "workflows",
      "schema",
      "CunnyLite-EX-V1",
    ]);
    expect(wfSchema.summary.name).toBe("CunnyLite-EX-V1.json");
    expect(wfSchema.controls.length).toBeGreaterThan(0);
    const wfCompiled = await cliJson<{ prompt: Record<string, unknown> }>([
      "workflows",
      "compile",
      "CunnyLite-EX-V1",
      "--positive",
      "1girl, solo",
    ]);
    expect(Object.keys(wfCompiled.prompt).length).toBeGreaterThan(0);

    // 2. Compute CLI + Runs submit CLI + Models CLI + Jobs CLI (list/get/logs/approve/cancel/input)
    await harness.updateSimState({
      authenticated: true,
      driveMounted: true,
      sessions: [
        {
          name: "comfy-l4",
          endpoint: "m-e2e-comfy-l4",
          hardware: "L4",
          shape: "STANDARD",
          variant: "GPU",
          isTracked: true,
        },
      ],
    });
    await cliJson(["compute", "local-start"]);
    const insts = await cliJson<Array<{ kind: string }>>(["compute", "instances"]);
    expect(insts.some((i) => i.kind === "local")).toBe(true);
    const cStatus = await cliJson<{ tunnel: { active: boolean } }>(["compute", "status"]);
    expect(typeof cStatus.tunnel.active).toBe("boolean");
    await cliJson(["compute", "local-stop"]);

    await harness.apiJson("/api/compute/colab/tunnel", {
      jsonBody: { session: "comfy-l4", localPort: harness.colabTunnelPort },
    });
    const runSub = await cliJson<{
      batch: { items: Array<{ submissionId: string }> };
      job: { id: string };
    }>([
      "runs",
      "submit",
      "--workflow",
      "CunnyLite-EX-V1",
      "--title",
      "CLI Submit Run",
      "--positive",
      "1girl, solo",
    ]);
    await expect
      .poll(async () => (await cliJson<{ status: string }>(["jobs", "get", runSub.job.id])).status, {
        timeout: 15_000,
      })
      .toBe("succeeded");
    const runsList = await cliJson<Array<{ submissionId: string; title: string }>>(["runs", "list"]);
    const cliRun = runsList.find((r) => r.title === "CLI Submit Run");
    expect(cliRun?.submissionId).toBeTruthy();
    const runDetail = await cliJson<{ summary: { submissionId: string } }>(["runs", "get", cliRun!.submissionId]);
    expect(runDetail.summary.submissionId).toBe(cliRun!.submissionId);

    const inv = await cliJson<{ entries: Array<{ id: string }> }>(["models", "inventory"]);
    expect(inv.entries.some((m) => m.id === "e2e_test_model")).toBe(true);
    const dlJobCli = await cliJson<{ id: string }>(["models", "download", "e2e_test_model"]);
    await expect
      .poll(async () => (await cliJson<{ status: string }>(["jobs", "get", dlJobCli.id])).status, { timeout: 15_000 })
      .toBe("succeeded");
    const verModel = await cliJson<{ status: string }>(["models", "verify", "e2e_test_model"]);
    expect(verModel.status).toBe("OK");

    // 3. Agent CLI subcommands + jobs approve / cancel / input / logs
    const cliTok = await cliJson<{ summary: { id: string }; token: string }>([
      "agent",
      "token-create",
      "cli-agent",
      "--cap",
      "metaRead,sceneRead,scenePropose,computeRead,computeControl",
    ]);
    const listedToks = await cliJson<Array<{ id: string }>>(["agent", "token-list"]);
    expect(listedToks.some((t) => t.id === cliTok.summary.id)).toBe(true);

    await expect
      .poll(async () => (await harness.apiJson<CollectionDto[]>("/api/studio/collections")).length, {
        timeout: 10_000,
      })
      .toBeGreaterThan(0);
    const cols = await harness.apiJson<CollectionDto[]>("/api/studio/collections");
    const cliGrant = await cliJson<{ id: string }>([
      "agent",
      "grant",
      "--token-id",
      cliTok.summary.id,
      "--kind",
      "collection",
      "--resource-id",
      cols[0]!.id,
      "--access",
      "propose",
      "--media-policy",
      "metadataOnly",
    ]);
    const cliGrants = await cliJson<Array<{ id: string }>>(["agent", "grants"]);
    expect(cliGrants.some((g) => g.id === cliGrant.id)).toBe(true);

    const cliProp1 = await harness.apiJson<{ id: string }>("/api/auth/proposals", {
      token: cliTok.token,
      jsonBody: {
        resourceKind: "collection",
        resourceId: cols[0]!.id,
        summary: "CLI apply proposal",
        patch: { addTags: ["blue_sky"] },
      },
    });
    const cliProp2 = await harness.apiJson<{ id: string }>("/api/auth/proposals", {
      token: cliTok.token,
      jsonBody: {
        resourceKind: "collection",
        resourceId: cols[0]!.id,
        summary: "CLI discard proposal",
        patch: { addTags: ["unused_tag"] },
      },
    });
    const props = await cliJson<Array<{ id: string }>>(["agent", "proposals"]);
    expect(props.length).toBeGreaterThanOrEqual(2);
    await cliJson(["agent", "proposal-apply", cliProp1.id]);
    await cliJson(["agent", "proposal-discard", cliProp2.id]);

    // Agent colab_up -> awaitingApproval -> CLI jobs approve -> succeeded; then colab-up interactive input + cancel
    const pendingColab = await harness.apiJson<{ id: string }>("/api/compute/colab/up", {
      token: cliTok.token,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    await cliJson(["jobs", "approve", pendingColab.id]);
    await expect
      .poll(async () => (await cliJson<{ status: string }>(["jobs", "get", pendingColab.id])).status, {
        timeout: 20_000,
      })
      .toBe("succeeded");
    const jList = await cliJson<Array<{ id: string }>>(["jobs", "list"]);
    expect(jList.some((j) => j.id === pendingColab.id)).toBe(true);
    const jLogs = await cliJson<Array<{ message: string }>>(["jobs", "logs", pendingColab.id]);
    expect(jLogs.length).toBeGreaterThan(0);
    await cliJson(["compute", "colab-stop"]);

    await harness.updateSimState({ mountPromptOnce: true, driveMounted: false });
    const waitJob = await cliJson<{ id: string }>(["compute", "colab-up", "--gpu", "L4"]);
    let promptId = "";
    await expect
      .poll(async () => {
        const snap = await cliJson<{ status: string; pendingPromptId?: string | null }>(["jobs", "get", waitJob.id]);
        promptId = snap.pendingPromptId ?? "";
        return snap.status;
      }, { timeout: 15_000 })
      .toBe("waitingInput");
    await cliJson(["jobs", "input", waitJob.id, "--prompt-id", promptId, "--reply", "\n"]);
    await cliJson(["jobs", "cancel", waitJob.id]);
    await cliJson(["compute", "colab-stop"]);

    await cliJson(["agent", "grant-revoke", cliGrant.id]);
    await cliJson(["agent", "token-revoke", cliTok.summary.id]);

    // 4. Real MCP over Streamable HTTP (/mcp) + Stdio (workbench mcp) across ALL 27 tools
    const httpOwner = new McpHttpClient(`${harness.baseUrl}/mcp`, harness.ownerToken);
    await httpOwner.initialize();
    const httpTools = await httpOwner.listTools();
    expect(httpTools.map((t) => t.name).sort()).toEqual([...ALL_27_MCP_TOOLS].sort());

    const healthMcp = extractToolJson<{ status: string; dictionaryEntries: number }>(
      await httpOwner.callTool("workbench_health"),
    );
    expect(healthMcp.status).toBe("ok");
    expect(healthMcp.dictionaryEntries).toBeGreaterThan(0);
    const dictMcp = extractToolJson<{ entries: unknown[] }>(await httpOwner.callTool("dictionary_search", { q: "1girl" }));
    expect(dictMcp.entries.length).toBeGreaterThan(0);
    const colMcp = extractToolJson<{ collections: CollectionDto[] }>(await httpOwner.callTool("collections_list"));
    expect(colMcp.collections.length).toBeGreaterThan(0);
    const compMcp = extractToolJson<{ positive: string }>(
      await httpOwner.callTool("scene_compile_prompt", { collectionId: cols[0]!.id }),
    );
    expect(typeof compMcp.positive).toBe("string");

    const mcpTok = await cliJson<{ summary: { id: string }; token: string }>([
      "agent",
      "token-create",
      "mcp-agent",
      "--cap",
      "metaRead,sceneRead,scenePropose",
    ]);
    const stdioAgent = new McpStdioClient(harness.cliBin, ["mcp", "--agent-token", mcpTok.token], cliEnv);
    try {
      await stdioAgent.initialize();
      const stdioTools = await stdioAgent.listTools();
      expect(stdioTools.map((t) => t.name).sort()).toEqual([...ALL_27_MCP_TOOLS].sort());
      const deniedTool = await stdioAgent.callTool("collection_get", { collectionId: cols[0]!.id });
      expect(deniedTool.error || deniedTool.result?.isError).toBeTruthy();

      await harness.apiJson("/api/auth/grants", {
        jsonBody: {
          tokenId: mcpTok.summary.id,
          resourceKind: "collection",
          resourceId: cols[0]!.id,
          accessLevel: "propose",
          mediaPolicy: "metadataOnly",
        },
      });
      const allowedTool = extractToolJson<{ collection: { id: string } }>(
        await stdioAgent.callTool("collection_get", { collectionId: cols[0]!.id }),
      );
      expect(allowedTool.collection.id).toBe(cols[0]!.id);
    } finally {
      await stdioAgent.close();
    }

    const auditEntries = await cliJson<Array<{ id: string; transport: string; decision: string }>>([
      "agent",
      "audit",
    ]);
    expect(auditEntries.length).toBeGreaterThanOrEqual(2);
    expect(auditEntries.some((e) => e.transport === "mcp" && e.decision === "deny")).toBe(true);
    expect(auditEntries.some((e) => e.transport === "mcp" && e.decision === "allow")).toBe(true);

    await cliJson(["agent", "token-revoke-all"]);

    // 5. Offline `workbench import-v1 --dry-run` + real import + verify imported DB via `workbench mcp --owner`
    const legacyFixture = await harness.buildLegacyV1Fixture();
    const importTarget = path.join(harness.tmpRoot, "imported_v2");
    const dryRun = await cliJson<{ dryRun: boolean; redactedSecretFields: string[] }>([
      "import-v1",
      legacyFixture.legacyDir,
      importTarget,
      "--dry-run",
    ]);
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.redactedSecretFields.some((k) => k.toLowerCase().includes("apikey"))).toBe(true);

    const realImport = await cliJson<{ dryRun: boolean; redactedSecretFields: string[] }>([
      "import-v1",
      legacyFixture.legacyDir,
      importTarget,
    ]);
    expect(realImport.dryRun).toBe(false);
    expect(fs.existsSync(path.join(importTarget, "studio.sqlite3"))).toBe(true);

    const importedMcp = new McpStdioClient(
      harness.cliBin,
      ["mcp", "--owner", "--data-dir", importTarget],
      harness.workerEnv(),
    );
    try {
      await importedMcp.initialize();
      const impCols = extractToolJson<{ collections: Array<{ title: string }> }>(
        await importedMcp.callTool("collections_list"),
      );
      expect(impCols.collections.some((c) => c.title === "Legacy Imported Collection")).toBe(true);
      const impRuns = extractToolJson<{ runs: Array<{ submissionId: string }> }>(
        await importedMcp.callTool("runs_list"),
      );
      expect(impRuns.runs.some((r) => r.submissionId === "legacy-run-1")).toBe(true);
      const impLoras = extractToolJson<{ projects: Array<{ name: string }> }>(
        await importedMcp.callTool("lora_projects_list"),
      );
      expect(impLoras.projects.some((p) => p.name === "legacy_char")).toBe(true);
    } finally {
      await importedMcp.close();
    }
  });
});
