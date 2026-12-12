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

interface SignedAssetDto { sha256: string; imageUrl?: string | null; thumbUrl?: string | null; maskUrl?: string | null }
interface CollectionSceneDto { id: string; title: string; sections: Array<{ title: string; tokens: Array<{ raw: string }> }> }
interface CollectionDetailDto { id: string; title: string; activeSceneId: string; collection: { id: string; title: string; scenes: CollectionSceneDto[] } }
interface CollectionSummaryDto { id: string; title: string; activeSceneId: string }

const COLAB_SESSION = {
  name: "comfy-l4",
  endpoint: "m-e2e-comfy-l4",
  hardware: "L4",
  shape: "STANDARD",
  variant: "GPU",
  isTracked: true,
};

test.describe("07 Agent Security, Share/Prefs/Popover/Proposal UI, All 10 CLI Subcommands & 27 MCP Tools", () => {
  test("exercises ShareWithAgentDialog, AgentPreferencesPane, ProposalDiffBanner apply/undo/discard, AgentAccessPopover approve/reject/revoke/revokeAll & MediaPolicy", async ({
    harness,
    authedPage,
  }) => {
    await harness.updateSimState({ authenticated: true, driveMounted: true, sessions: [COLAB_SESSION] });

    // 1. AgentPreferencesPane + AgentMintTokenDialog: mint token, copy secret/stdio/HTTP URL, dismiss secret
    await authedPage.getByRole("button", { name: "设置", exact: true }).click();
    const prefsDialog = authedPage.getByRole("dialog");
    await prefsDialog.getByRole("button", { name: "Agent 访问" }).click();

    await prefsDialog.getByRole("button", { name: "新建令牌" }).click();
    const mintDialog = authedPage.getByRole("dialog", { name: "新建 Agent 令牌" });
    await mintDialog.getByLabel("令牌名称").fill("e2e-ui-agent");
    // Choose "完整运维协作" preset (includes scene/run/asset/lora/computeRead) and add computeControl via custom caps
    await mintDialog.getByRole("button", { name: /完整运维协作/ }).click();
    await mintDialog.getByRole("button", { name: /自定义能力范围/ }).click();
    const computeCtrlBox = mintDialog.getByRole("checkbox", { name: /控制算力实例/ });
    if ((await computeCtrlBox.getAttribute("aria-checked")) !== "true") {
      await computeCtrlBox.click();
    }
    await mintDialog.getByRole("button", { name: "签发令牌" }).click();

    const secretCode = mintDialog.locator("code.agent-mint-dialog__code").first();
    await expect(secretCode).toContainText(/^cw_ag_/, { timeout: 10_000 });
    const agentSecret = ((await secretCode.textContent()) ?? "").trim();

    // Exercise copy buttons for secret, stdio cmd, and HTTP endpoint
    const copyBtns = mintDialog.getByRole("button", { name: "复制", exact: true });
    expect(await copyBtns.count()).toBeGreaterThanOrEqual(3);
    await copyBtns.nth(0).click();
    await copyBtns.nth(1).click();
    await copyBtns.nth(2).click();

    await mintDialog.getByRole("button", { name: "我已复制" }).click();
    await expect(mintDialog).toBeHidden();
    await expect(prefsDialog.getByText("e2e-ui-agent")).toBeVisible();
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
    const collections = await harness.apiJson<CollectionSummaryDto[]>("/api/studio/collections");
    const colId = collections[0]!.id;

    expect((await harness.api(`/api/studio/collections/${colId}`, { token: agentSecret })).status).toBe(403);
    expect((await harness.api(`/api/assets/${safeAsset.sha256}`, { token: agentSecret })).status).toBe(403);
    expect((await harness.api(`/api/studio/collections?token=${agentSecret}`, { token: null })).status).toBe(401);
    expect((await harness.api(`/api/media/blob/${safeAsset.sha256}?token=${agentSecret}`, { token: null })).status).toBe(401);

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
    expect(safeMetaList.find((a) => a.sha256 === safeAsset.sha256)?.imageUrl ?? null).toBeNull();
    expect((await harness.api(`/api/assets/${safeAsset.sha256}/signed-urls`, { token: agentSecret })).status).toBe(403);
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
    const safeSigned = await harness.apiJson<{ blobUrl: string }>(
      `/api/assets/${safeAsset.sha256}/signed-urls`,
      { token: agentSecret },
    );
    const safeMediaFetch = await fetch(`${harness.baseUrl}${safeSigned.blobUrl}`);
    expect(safeMediaFetch.status).toBe(200);
    expect(safeMediaFetch.headers.get("content-type")).toContain("image/png");

    const gNsfwSafe = await harness.apiJson<{ id: string }>("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "asset",
        resourceId: nsfwAsset.sha256,
        accessLevel: "read",
        mediaPolicy: "safeImagesOnly",
      },
    });
    const nsfwDetail = await harness.apiJson<{ redacted: boolean; mediaUrl?: string | null }>(
      `/api/assets/${nsfwAsset.sha256}`,
      { token: agentSecret },
    );
    expect(nsfwDetail.redacted).toBe(true);
    expect(nsfwDetail.mediaUrl ?? null).toBeNull();
    expect((await harness.api(`/api/assets/${nsfwAsset.sha256}/signed-urls`, { token: agentSecret })).status).toBe(403);
    await harness.apiJson(`/api/auth/grants/${gNsfwSafe.id}`, { method: "DELETE" });

    await harness.apiJson("/api/auth/grants", {
      jsonBody: {
        tokenId: agentTokenId,
        resourceKind: "asset",
        resourceId: nsfwAsset.sha256,
        accessLevel: "read",
        mediaPolicy: "includeNsfw",
      },
    });
    const nsfwAllowed = await harness.apiJson<{ blobUrl: string }>(
      `/api/assets/${nsfwAsset.sha256}/signed-urls`,
      { token: agentSecret },
    );
    expect((await fetch(`${harness.baseUrl}${nsfwAllowed.blobUrl}`)).status).toBe(200);

    // 5. Open ShareWithAgentDialog via REAL Studio UI: inline mint + copy, accessLevel/mediaPolicy/TTL, grant & revoke
    await authedPage.getByRole("button", { name: "共享给 Agent" }).click();
    const shareDialog = authedPage.getByRole("dialog");
    await expect(shareDialog.getByText("共享给外部 Agent")).toBeVisible({ timeout: 5_000 });

    // Inline create a temporary token + copy secret
    await shareDialog.getByPlaceholder("例如：Claude Code / 审查助手").fill("inline-temp-agent");
    await shareDialog.getByRole("button", { name: "新建令牌" }).click();
    await expect(shareDialog.locator("code.share-agent-dialog__secret-code")).toContainText(/^cw_ag_/, {
      timeout: 10_000,
    });
    await shareDialog.getByRole("button", { name: "复制" }).click();

    // Exercise AccessLevel, MediaPolicy, and TTL segmented controls, then grant temporary token and revoke it
    await shareDialog.getByRole("button", { name: "可运行" }).click();
    await shareDialog.getByRole("button", { name: "包含 NSFW" }).click();
    await shareDialog.getByRole("button", { name: "15 分钟" }).click();
    await shareDialog.getByRole("button", { name: "24 小时" }).click();
    await shareDialog.getByRole("button", { name: "永不" }).click();
    await shareDialog.getByRole("button", { name: "授予访问权限" }).click();
    await expect(shareDialog.getByText("此资源的现有授权")).toBeVisible({ timeout: 10_000 });
    await expect(shareDialog.getByText(/inline-temp-agent \(可运行/)).toBeVisible();
    await shareDialog.getByRole("button", { name: "撤销" }).first().click();
    await expect(shareDialog.getByText(/inline-temp-agent \(可运行/)).toHaveCount(0, { timeout: 10_000 });

    // Now grant collection propose + safeImagesOnly + 1h to e2e-ui-agent via ShareWithAgentDialog UI
    await shareDialog.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: "e2e-ui-agent" }).click();
    await shareDialog.getByRole("button", { name: "可提案" }).click();
    await shareDialog.getByRole("button", { name: "仅安全图片" }).click();
    await shareDialog.getByRole("button", { name: "1 小时" }).click();
    await shareDialog.getByRole("button", { name: "授予访问权限" }).click();
    await expect(shareDialog.getByText(/e2e-ui-agent \(可提案 · 仅安全图片\)/)).toBeVisible({ timeout: 10_000 });
    await shareDialog.getByRole("button", { name: "关闭" }).first().click();
    await expect(shareDialog).toBeHidden({ timeout: 5_000 });

    // 6. Stage TWO proposals using Wave 2 discriminated patch ("op": "patchScene") -> Apply + Undo & Discard via UI
    const propApply = await harness.apiJson<{ id: string }>("/api/auth/proposals", {
      token: agentSecret,
      jsonBody: {
        resourceKind: "collection",
        resourceId: colId,
        summary: "Add sunrise atmosphere tag",
        patch: { op: "patchScene", addTokens: ["sunrise"] },
      },
    });
    const propDiscard = await harness.apiJson<{ id: string }>("/api/auth/proposals", {
      token: agentSecret,
      jsonBody: {
        resourceKind: "collection",
        resourceId: colId,
        summary: "Discard unwanted tag",
        patch: { op: "patchScene", addTokens: ["unwanted_noise"] },
      },
    });

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    const applyBanner = authedPage
      .locator(".proposal-banner")
      .filter({ hasText: "Add sunrise atmosphere tag" });
    const discardBanner = authedPage
      .locator(".proposal-banner")
      .filter({ hasText: "Discard unwanted tag" });
    await expect(applyBanner).toBeVisible({ timeout: 10_000 });
    await expect(discardBanner).toBeVisible({ timeout: 10_000 });

    await applyBanner.getByRole("button", { name: "查看变更" }).click();
    await expect(applyBanner.locator("pre.proposal-banner__diff")).toContainText("sunrise");
    await applyBanner.getByRole("button", { name: "应用提案" }).click();
    await expect(authedPage.getByRole("button", { name: /sunrise/ })).toBeVisible({ timeout: 10_000 });

    // Verify server-side collection mutated by proposal apply, then Undo in Studio
    const colAfterApply = await harness.apiJson<CollectionDetailDto>(`/api/studio/collections/${colId}`);
    const hasSunrise = colAfterApply.collection.scenes.some((sc) =>
      sc.sections.some((sec) => sec.tokens.some((tok) => tok.raw === "sunrise")),
    );
    expect(hasSunrise).toBe(true);
    await authedPage.getByRole("button", { name: "撤销" }).click();
    await expect(authedPage.getByRole("button", { name: /sunrise/ })).toHaveCount(0);

    // Discard second proposal via REAL UI "丢弃" button
    await discardBanner.getByRole("button", { name: "丢弃" }).click();
    await expect(discardBanner).toBeHidden({ timeout: 10_000 });
    const allProps = await harness.apiJson<Array<{ id: string; status: string }>>("/api/auth/proposals");
    expect(allProps.find((p) => p.id === propApply.id)?.status).toBe("applied");
    expect(allProps.find((p) => p.id === propDiscard.id)?.status).toBe("discarded");

    // 7. AgentAccessPopover: reject job 1, approve job 2, inspect audit, revoke individual grant, open settings -> revoke token -> Emergency Revoke All
    const jobReject = await harness.apiJson<{ id: string; status: string }>("/api/compute/colab/up", {
      token: agentSecret,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    const jobApprove = await harness.apiJson<{ id: string; status: string }>("/api/compute/colab/up", {
      token: agentSecret,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    expect(jobReject.status).toBe("awaitingApproval");
    expect(jobApprove.status).toBe("awaitingApproval");

    await authedPage.getByRole("button", { name: "Agent 访问控制" }).click();
    const agentPopover = authedPage.getByRole("dialog", { name: "Agent 访问控制" });
    await expect(agentPopover.getByText("待审批任务")).toBeVisible({ timeout: 10_000 });
    await expect(agentPopover.getByText("生效中的资源授权")).toBeVisible();
    await expect(agentPopover.getByText("最近访问记录")).toBeVisible();

    // Reject one pending job via popover "拒绝" button
    await agentPopover.getByRole("button", { name: "拒绝" }).first().click();
    await expect(authedPage.getByText("已拒绝任务")).toBeVisible({ timeout: 10_000 });

    // Approve the other pending job via popover "批准" button
    await agentPopover.getByRole("button", { name: "批准" }).first().click();
    await expect(authedPage.getByText("已批准任务执行")).toBeVisible({ timeout: 10_000 });

    await expect
      .poll(
        async () => {
          const [s1, s2] = await Promise.all([
            harness.apiJson<{ status: string }>(`/api/jobs/${jobReject.id}`),
            harness.apiJson<{ status: string }>(`/api/jobs/${jobApprove.id}`),
          ]);
          const statuses = [s1.status, s2.status].sort();
          return statuses.join(",");
        },
        { timeout: 25_000 },
      )
      .toBe("cancelled,succeeded");
    await harness.apiJson("/api/compute/colab/stop", { method: "POST" });

    // Revoke collection grant individually via AgentAccessPopover UI -> verify immediate 403
    const colGrantRow = agentPopover
      .locator(".agent-access-popover__row")
      .filter({ hasText: `提示词集合 · ${colId}` })
      .first();
    await expect(colGrantRow).toBeVisible({ timeout: 10_000 });
    await colGrantRow.getByRole("button", { name: "撤销" }).click();
    await expect
      .poll(async () => (await harness.api(`/api/studio/collections/${colId}`, { token: agentSecret })).status, {
        timeout: 10_000,
      })
      .toBe(403);

    // Open Settings via AgentAccessPopover "管理令牌" -> revoke inline-temp-agent token via AgentPreferencesPane UI + check History & Audit tabs
    await agentPopover.getByRole("button", { name: "管理令牌" }).click();
    const settingsDlg = authedPage.getByRole("dialog");
    const tempTokRow = settingsDlg.locator(".agent-prefs__row").filter({ hasText: "inline-temp-agent" }).first();
    await expect(tempTokRow).toBeVisible({ timeout: 10_000 });
    await tempTokRow.getByRole("button", { name: "撤销" }).click();
    await expect(tempTokRow).toHaveCount(0, { timeout: 10_000 });

    await settingsDlg.getByRole("tab", { name: /历史记录/ }).click();
    const historyRow = settingsDlg.locator(".agent-prefs__row").filter({ hasText: "inline-temp-agent" }).first();
    await expect(historyRow.getByText("已撤销")).toBeVisible({ timeout: 10_000 });

    await settingsDlg.getByRole("tab", { name: "访问审计" }).click();
    await expect(settingsDlg.locator(".agent-prefs__row").first()).toBeVisible({ timeout: 10_000 });

    await authedPage.keyboard.press("Escape");
    await expect(settingsDlg).toBeHidden({ timeout: 5_000 });

    // Emergency Revoke All via AgentAccessPopover UI -> agentSecret immediately 401
    await authedPage.getByRole("button", { name: "Agent 访问控制" }).click();
    await agentPopover.getByRole("button", { name: "全部撤销" }).click();
    await expect(authedPage.getByText("已撤销全部 Agent 令牌与授权")).toBeVisible({ timeout: 10_000 });
    expect((await harness.api("/api/studio/collections", { token: agentSecret })).status).toBe(401);
  });

  test("exercises all 10 workbench CLI subcommands (incl. server-side proposal-apply & RevokeAll.revoked) and real HTTP + Stdio MCP across all 27 tools", async ({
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

    // 1. Meta / Settings / Dict / Workflows
    expect((await cliJson<{ ok: boolean }>(["health"])).ok).toBe(true);
    expect(await cliJson<Record<string, unknown>>(["settings", "schema"])).toBeTruthy();
    expect(
      (await cliJson<{ showTagTranslations: string }>(["settings", "set", "showTagTranslations", "off"]))
        .showTagTranslations,
    ).toBe("off");
    expect((await cliJson<{ showTagTranslations: string }>(["settings", "get"])).showTagTranslations).toBe("off");

    expect((await cliJson<{ entries: Array<{ tag: string }> }>(["dict", "search", "1girl"])).entries.length).toBeGreaterThan(0);
    expect((await cliJson<{ items: Array<{ query: string }> }>(["dict", "lookup", "1girl", "solo"])).items.length).toBe(2);
    expect(Array.isArray(await cliJson<unknown[]>(["dict", "lint", "1girl, solo"]))).toBe(true);

    expect((await cliJson<Array<{ name: string }>>(["workflows", "list"])).some((w) => w.name.includes("CunnyLite"))).toBe(true);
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

    // 2. Compute CLI + Runs submit CLI + Models CLI + Jobs CLI
    await harness.updateSimState({ authenticated: true, driveMounted: true, sessions: [COLAB_SESSION] });
    await cliJson(["compute", "local-start"]);
    expect((await cliJson<Array<{ kind: string }>>(["compute", "instances"])).some((i) => i.kind === "local")).toBe(true);
    expect(typeof (await cliJson<{ tunnel: { active: boolean } }>(["compute", "status"])).tunnel.active).toBe("boolean");
    await cliJson(["compute", "local-stop"]);

    await harness.apiJson("/api/compute/colab/tunnel", {
      jsonBody: { session: "comfy-l4", localPort: harness.colabTunnelPort },
    });
    const runSub = await cliJson<{ job: { id: string } }>([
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
    expect((await cliJson<{ summary: { submissionId: string } }>(["runs", "get", cliRun!.submissionId])).summary.submissionId).toBe(
      cliRun!.submissionId,
    );

    expect((await cliJson<{ entries: Array<{ id: string }> }>(["models", "inventory"])).entries.some((m) => m.id === "e2e_test_model")).toBe(true);
    const dlJobCli = await cliJson<{ id: string }>(["models", "download", "e2e_test_model"]);
    await expect
      .poll(async () => (await cliJson<{ status: string }>(["jobs", "get", dlJobCli.id])).status, { timeout: 15_000 })
      .toBe("succeeded");
    expect((await cliJson<{ status: string }>(["models", "verify", "e2e_test_model"])).status).toBe("OK");

    // 3. Agent CLI subcommands: proposal-apply mutates SQLite Collection/Scene server-side + jobs approve/input/cancel
    const cliTok = await cliJson<{ summary: { id: string }; token: string }>([
      "agent",
      "token-create",
      "cli-agent",
      "--cap",
      "metaRead,sceneRead,scenePropose,computeRead,computeControl",
    ]);
    expect((await cliJson<Array<{ id: string }>>(["agent", "token-list"])).some((t) => t.id === cliTok.summary.id)).toBe(true);

    const cols = await harness.apiJson<CollectionSummaryDto[]>("/api/studio/collections");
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
    expect((await cliJson<Array<{ id: string }>>(["agent", "grants"])).some((g) => g.id === cliGrant.id)).toBe(true);

    const cliProp1 = await harness.apiJson<{ id: string }>("/api/auth/proposals", {
      token: cliTok.token,
      jsonBody: {
        resourceKind: "collection",
        resourceId: cols[0]!.id,
        summary: "CLI apply proposal",
        patch: { op: "patchScene", addTokens: ["blue_sky"] },
      },
    });
    const cliProp2 = await harness.apiJson<{ id: string }>("/api/auth/proposals", {
      token: cliTok.token,
      jsonBody: {
        resourceKind: "collection",
        resourceId: cols[0]!.id,
        summary: "CLI discard proposal",
        patch: { op: "patchScene", addTokens: ["unused_tag"] },
      },
    });
    expect((await cliJson<Array<{ id: string }>>(["agent", "proposals"])).length).toBeGreaterThanOrEqual(2);

    const applyResp = await cliJson<{
      proposal: { id: string; status: string };
      collection?: CollectionDetailDto | null;
    }>(["agent", "proposal-apply", cliProp1.id]);
    expect(applyResp.proposal.status).toBe("applied");
    expect(applyResp.collection).toBeTruthy();

    // Verify SQLite persisted mutation on collection scene
    const persistedCol = await harness.apiJson<CollectionDetailDto>(`/api/studio/collections/${cols[0]!.id}`);
    const hasBlueSky = persistedCol.collection.scenes.some((sc) =>
      sc.sections.some((sec) => sec.tokens.some((tok) => tok.raw === "blue_sky")),
    );
    expect(hasBlueSky).toBe(true);
    await cliJson(["agent", "proposal-discard", cliProp2.id]);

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
    expect((await cliJson<Array<{ id: string }>>(["jobs", "list"])).some((j) => j.id === pendingColab.id)).toBe(true);
    expect((await cliJson<Array<{ message: string }>>(["jobs", "logs", pendingColab.id])).length).toBeGreaterThan(0);
    await cliJson(["compute", "colab-stop"]);

    await harness.updateSimState({ mountPromptOnce: true, driveMounted: false });
    const waitJob = await cliJson<{ id: string }>(["compute", "colab-up", "--gpu", "L4"]);
    let promptId = "";
    await expect
      .poll(
        async () => {
          const snap = await cliJson<{ status: string; pendingPromptId?: string | null }>(["jobs", "get", waitJob.id]);
          promptId = snap.pendingPromptId ?? "";
          return snap.status;
        },
        { timeout: 15_000 },
      )
      .toBe("waitingInput");
    await cliJson(["jobs", "input", waitJob.id, "--prompt-id", promptId, "--reply", "\n"]);
    await cliJson(["jobs", "cancel", waitJob.id]);
    await cliJson(["compute", "colab-stop"]);

    await cliJson(["agent", "grant-revoke", cliGrant.id]);
    await cliJson(["agent", "token-revoke", cliTok.summary.id]);

    // 4. Real MCP over Streamable HTTP (/mcp) + Stdio (workbench mcp) across ALL 47 tools
    const httpOwner = new McpHttpClient(`${harness.baseUrl}/mcp`, harness.ownerToken);
    await httpOwner.initialize();
    const httpTools = await httpOwner.listTools();
    expect(httpTools.map((t) => t.name).sort()).toEqual([...ALL_47_MCP_TOOLS].sort());

    const healthMcp = extractToolJson<{ status: string; dictionaryEntries: number }>(
      await httpOwner.callTool("workbench_health"),
    );
    expect(healthMcp.status).toBe("ok");
    expect(healthMcp.dictionaryEntries).toBeGreaterThan(0);
    expect(
      extractToolJson<{ entries: unknown[] }>(await httpOwner.callTool("dictionary_search", { q: "1girl" })).entries
        .length,
    ).toBeGreaterThan(0);
    expect(
      extractToolJson<{ collections: CollectionSummaryDto[] }>(await httpOwner.callTool("collections_list")).collections
        .length,
    ).toBeGreaterThan(0);
    expect(
      typeof extractToolJson<{ positive: string }>(
        await httpOwner.callTool("scene_compile_prompt", { collectionId: cols[0]!.id }),
      ).positive,
    ).toBe("string");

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
      expect(stdioTools.map((t) => t.name).sort()).toEqual([...ALL_47_MCP_TOOLS].sort());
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

    const auditEntries = await cliJson<Array<{ id: string; transport: string; decision: string }>>(["agent", "audit"]);
    expect(auditEntries.length).toBeGreaterThanOrEqual(2);
    expect(auditEntries.some((e) => e.transport === "mcp" && e.decision === "deny")).toBe(true);
    expect(auditEntries.some((e) => e.transport === "mcp" && e.decision === "allow")).toBe(true);

    // Wave 2 contract: RevokeAllTokensResponse uses { revoked: number }
    const revokeAllRes = await cliJson<{ revoked: number }>(["agent", "token-revoke-all"]);
    expect(typeof revokeAllRes.revoked).toBe("number");
    expect(revokeAllRes.revoked).toBeGreaterThanOrEqual(1);
  });
});
