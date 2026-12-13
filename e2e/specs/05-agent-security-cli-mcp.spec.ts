import { McpHttpClient, McpStdioClient, extractToolJson, runWorkbenchCli } from "../src/cli_mcp.ts";
import { expect, test } from "../src/fixtures.ts";

const ALL_47_MCP_TOOLS = [
  "agent_whoami", "asset_effective_tags", "asset_get", "asset_image_read", "assets_list",
  "collection_get", "collections_list", "compute_colab_stop", "compute_colab_tunnel",
  "compute_colab_up", "compute_instances_list", "compute_preflight", "compute_select_instance",
  "compute_status", "dictionary_lint", "dictionary_lookup", "dictionary_search",
  "generation_submit", "job_cancel", "job_get", "job_logs", "jobs_list", "lora_attach_train",
  "lora_dataset_audit", "lora_deploy", "lora_item_exclude", "lora_plan", "lora_prepare_dataset",
  "lora_project_config_update", "lora_project_get", "lora_projects_list", "lora_propose_caption",
  "lora_propose_captions_batch", "lora_readiness", "lora_start_training", "lora_watermark_scan",
  "models_inventory", "proposal_create", "proposals_list", "run_get", "runs_list",
  "scene_compile_prompt", "vision_analyze", "vision_nsfw_check", "workbench_health",
  "workflow_schema", "workflows_list",
] as const;

test.describe("05 Agent Security, Proposals, CLI & HTTP/Stdio MCP", () => {
  test("verifies default-deny, MediaPolicy, UI grant/proposal/revokeAll, workbench CLI, and all 47 MCP tools", async ({
    harness,
    authedPage,
  }) => {
    await harness.updateSimState({
      authenticated: true,
      driveMounted: true,
      sessions: [{ name: "comfy-l4", endpoint: "m-e2e-comfy-l4", hardware: "L4", shape: "STANDARD", variant: "GPU", isTracked: true }],
    });

    // 1. Mint scoped cw_ag_* token via Settings -> Agent Preferences UI
    await authedPage.getByRole("button", { name: "设置", exact: true }).click();
    const prefsDlg = authedPage.getByRole("dialog");
    await prefsDlg.getByRole("button", { name: "Agent 访问" }).click();
    await prefsDlg.getByRole("button", { name: "新建令牌" }).click();
    const mintDlg = authedPage.getByRole("dialog", { name: "新建 Agent 令牌" });
    await mintDlg.getByLabel("令牌名称").fill("e2e-ui-agent");
    await mintDlg.getByRole("button", { name: /完整运维协作/ }).click();
    await mintDlg.getByRole("button", { name: "签发令牌" }).click();
    const secretCode = mintDlg.locator("code.agent-mint-dialog__code").first();
    await expect(secretCode).toContainText(/^cw_ag_/, { timeout: 8_000 });
    const agentSecret = ((await secretCode.textContent()) ?? "").trim();
    await mintDlg.getByRole("button", { name: "我已复制" }).click();
    await expect(mintDlg).toBeHidden();
    await prefsDlg.getByRole("button", { name: "关闭" }).click();
    await expect(prefsDlg).toBeHidden();

    const tokens = await harness.apiJson<Array<{ id: string; name: string }>>("/api/auth/tokens");
    const agentTokenId = tokens.find((t) => t.name === "e2e-ui-agent")!.id;

    // 2. Import safe + NSFW assets -> enforce default-deny 403 & MediaPolicy (metadataOnly / safeImagesOnly / includeNsfw)
    const safeAsset = await harness.createTempPngFile("sec_safe.png", { rgba: [60, 180, 120, 255] });
    const nsfwAsset = await harness.createTempPngFile("sec_nsfw.png", { rgba: [230, 60, 90, 255], nsfw: true });
    await Promise.all([
      harness.api("/api/assets/import", { method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array(safeAsset.bytes) }),
      harness.api("/api/assets/import", { method: "POST", headers: { "Content-Type": "image/png" }, body: new Uint8Array(nsfwAsset.bytes) }),
    ]);
    const scanJob = await harness.apiJson<{ id: string }>("/api/vision/nsfw-scan", {
      jsonBody: { sha256s: [safeAsset.sha256, nsfwAsset.sha256] },
    });
    await expect
      .poll(async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${scanJob.id}`)).status, { timeout: 10_000 })
      .toBe("succeeded");

    const cols = await harness.apiJson<Array<{ id: string }>>("/api/studio/collections");
    const colId = cols[0]!.id;
    expect((await harness.api(`/api/studio/collections/${colId}`, { token: agentSecret })).status).toBe(403);
    expect((await harness.api(`/api/assets/${safeAsset.sha256}`, { token: agentSecret })).status).toBe(403);
    expect((await harness.api(`/api/media/blob/${safeAsset.sha256}?token=${agentSecret}`, { token: null })).status).toBe(401);

    await harness.apiJson("/api/auth/grants", {
      jsonBody: { tokenId: agentTokenId, resourceKind: "asset", resourceId: nsfwAsset.sha256, accessLevel: "read", mediaPolicy: "safeImagesOnly" },
    });
    const redactedNsfw = await harness.apiJson<{ redacted: boolean; mediaUrl?: string | null }>(`/api/assets/${nsfwAsset.sha256}`, { token: agentSecret });
    expect(redactedNsfw.redacted).toBe(true);
    expect(redactedNsfw.mediaUrl ?? null).toBeNull();

    // 3. Share collection via ShareWithAgentDialog -> Agent proposal Apply + Undo via ProposalDiffBanner
    await authedPage.getByRole("button", { name: "共享给 Agent" }).click();
    const shareDlg = authedPage.getByRole("dialog");
    await shareDlg.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: "e2e-ui-agent" }).click();
    await shareDlg.getByRole("button", { name: "可提案" }).click();
    await shareDlg.getByRole("button", { name: "授予访问权限" }).click();
    await expect(shareDlg.getByText(/e2e-ui-agent.*可提案/)).toBeVisible({ timeout: 8_000 });
    await shareDlg.getByRole("button", { name: "关闭" }).first().click();

    await harness.apiJson("/api/auth/proposals", {
      token: agentSecret,
      jsonBody: { resourceKind: "collection", resourceId: colId, summary: "Add sunrise", patch: { op: "patchScene", addTokens: ["sunrise"] } },
    });
    await authedPage.reload({ waitUntil: "domcontentloaded" });
    const banner = authedPage.locator(".proposal-banner").filter({ hasText: "Add sunrise" });
    await banner.getByRole("button", { name: "应用提案" }).click();
    await expect(authedPage.getByRole("button", { name: /sunrise/ })).toBeVisible({ timeout: 8_000 });
    await authedPage.getByRole("button", { name: "撤销" }).click();
    await expect(authedPage.getByRole("button", { name: /sunrise/ })).toHaveCount(0);

    // Emergency Revoke All via AgentAccessPopover
    await authedPage.getByRole("button", { name: "Agent 访问控制" }).click();
    await authedPage.getByRole("dialog", { name: "Agent 访问控制" }).getByRole("button", { name: "全部撤销" }).click();
    await expect(authedPage.getByText("已撤销全部 Agent 令牌与授权")).toBeVisible({ timeout: 8_000 });
    expect((await harness.api("/api/studio/collections", { token: agentSecret })).status).toBe(401);

    // 4. Real workbench CLI + HTTP & Stdio MCP (all 47 tools + grant deny->allow->audit)
    const cliEnv = harness.cliEnv();
    const cliJson = async <T = unknown>(args: string[]): Promise<T> => {
      const res = await runWorkbenchCli(harness.cliBin, ["--json", ...args], { env: cliEnv });
      expect(res.code, `CLI failed (${args.join(" ")}): ${res.stderr}`).toBe(0);
      return JSON.parse(res.stdout) as T;
    };

    const healthCli = await cliJson<{ ok: boolean; apiVersion: number }>(["health"]);
    expect(healthCli.ok).toBe(true);
    expect(
      (await cliJson<{ entries: Array<{ canonical: string }> }>(["dict", "search", "1girl", "--limit", "3"])).entries.length,
    ).toBeGreaterThan(0);

    const httpOwner = new McpHttpClient(`${harness.baseUrl}/mcp`, harness.ownerToken);
    await httpOwner.initialize();
    const httpTools = await httpOwner.listTools();
    expect(httpTools.map((t) => t.name).sort()).toEqual([...ALL_47_MCP_TOOLS].sort());
    expect(extractToolJson<{ status: string }>(await httpOwner.callTool("workbench_health")).status).toBe("ok");

    const mcpTok = await cliJson<{ summary: { id: string }; token: string }>(["agent", "token-create", "mcp-agent", "--cap", "metaRead,sceneRead"]);
    const stdioAgent = new McpStdioClient(harness.cliBin, ["mcp", "--agent-token", mcpTok.token], cliEnv);
    try {
      await stdioAgent.initialize();
      const denied = await stdioAgent.callTool("collection_get", { collectionId: colId });
      expect(denied.error || denied.result?.isError).toBeTruthy();

      await cliJson(["agent", "grant", "--token-id", mcpTok.summary.id, "--kind", "collection", "--resource-id", colId, "--access", "read"]);
      const allowed = extractToolJson<{ collection: { id: string } }>(await stdioAgent.callTool("collection_get", { collectionId: colId }));
      expect(allowed.collection.id).toBe(colId);
    } finally {
      await stdioAgent.close();
    }

    const audit = await cliJson<Array<{ transport: string; decision: string }>>(["agent", "audit"]);
    expect(audit.some((e) => e.transport === "mcp" && e.decision === "deny")).toBe(true);
    expect(audit.some((e) => e.transport === "mcp" && e.decision === "allow")).toBe(true);
  });
});
