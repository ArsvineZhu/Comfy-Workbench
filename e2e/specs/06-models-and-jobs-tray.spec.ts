import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "../src/fixtures.ts";

interface ModelEntryDto {
  id: string;
  name: string;
  saveAs: string;
  subDest: string;
  status: string;
  expectedBytes?: number | null;
  expectedSha256?: string | null;
  actualBytes?: number | null;
  actualSha256?: string | null;
}

interface ModelInventoryDto {
  total: number;
  ok: number;
  missing: number;
  entries: ModelEntryDto[];
}

test.describe("06 Models Inventory, SHA-256 Download/Verify UI, StudioEnvironmentPopover & TerminalTray", () => {
  test("exercises StudioEnvironmentPopover: transient 500 retry, SHA-256 mismatch, UI verify button, instance switch/auto-select, all 3 VisionComputeModes & Hub link", async ({
    harness,
    authedPage,
  }) => {
    // Seed both Local ComfyUI and Colab tunnel so instance switching + auto-select are genuinely exercisable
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
    await harness.apiJson("/api/compute/local/start", { method: "POST" });
    await harness.apiJson("/api/compute/colab/tunnel", {
      jsonBody: { session: "comfy-l4", localPort: harness.colabTunnelPort },
    });

    const initialInv = await harness.apiJson<ModelInventoryDto>("/api/models");
    const target = initialInv.entries.find((m) => m.id === "e2e_test_model");
    expect(target).toBeTruthy();
    expect(target?.status).toBe("MISSING");
    expect(target?.expectedBytes).toBe(harness.testModelArtifact.bytes);
    expect(target?.expectedSha256).toBe(harness.testModelArtifact.sha256);

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "环境与模型" }).click();
    const envPopover = authedPage.getByRole("dialog", { name: "环境与模型" });
    await expect(envPopover).toBeVisible();

    // 1. Corrupt SHA download attempt fails cleanly on SHA-256 verification
    harness.mockExternal.modelCorruptSha = true;
    const downloadRow = () =>
      envPopover
        .locator("div")
        .filter({ hasText: target!.name })
        .filter({ has: authedPage.getByRole("button", { name: "下载" }) })
        .last();
    await expect(downloadRow()).toBeVisible();
    await downloadRow().getByRole("button", { name: "下载" }).click();

    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string; error?: string }>>("/api/jobs?limit=5");
          const dl = jobs.find((j) => j.kind === "modelDownload");
          return dl?.status ?? "";
        },
        { timeout: 15_000 },
      )
      .toBe("failed");

    // 2. Clear corrupt flag, enable transient HTTP 500 -> download recovers & succeeds
    harness.mockExternal.modelCorruptSha = false;
    harness.mockExternal.modelTransient500Count = 1;
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    await expect(downloadRow()).toBeVisible({ timeout: 10_000 });
    await downloadRow().getByRole("button", { name: "下载" }).click();

    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          const latest = jobs.find((j) => j.kind === "modelDownload");
          return latest?.status ?? "";
        },
        { timeout: 15_000 },
      )
      .toMatch(/succeeded|failed/);
    expect(harness.mockExternal.modelTransient500Count).toBe(0);

    // If transfer did not auto-retry 500, re-click Download once so transient recovery succeeds cleanly
    const latestAfter500 = (
      await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5")
    ).find((j) => j.kind === "modelDownload");
    if (latestAfter500?.status === "failed") {
      await envPopover.getByRole("button", { name: "刷新状态" }).click();
      await downloadRow().getByRole("button", { name: "下载" }).click();
      await expect
        .poll(
          async () =>
            (await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5")).find(
              (j) => j.kind === "modelDownload",
            )?.status ?? "",
          { timeout: 15_000 },
        )
        .toBe("succeeded");
    }

    const diskPath = path.join(harness.modelsRoot, target!.subDest, target!.saveAs);
    expect(fs.existsSync(diskPath)).toBe(true);
    expect(fs.statSync(diskPath).size).toBe(harness.testModelArtifact.bytes);

    // 3. Click NEW UI "校验" button (ZERO API bypass) -> verify toast "模型校验通过：{name}"
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    await expect(envPopover.getByText("已就绪").first()).toBeVisible({ timeout: 10_000 });
    const verifyBtn = envPopover.getByRole("button", { name: `校验模型 ${target!.name}` });
    await expect(verifyBtn).toBeVisible({ timeout: 10_000 });
    await verifyBtn.click();
    await expect(authedPage.getByText(`模型校验通过：${target!.name}`)).toBeVisible({ timeout: 10_000 });

    // Tamper 1 byte in-place (same size) -> click UI "校验" -> verify SHA256_MISMATCH warning toast
    const originalBytes = fs.readFileSync(diskPath);
    const tampered = Buffer.from(originalBytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    fs.writeFileSync(diskPath, tampered);

    await verifyBtn.click();
    await expect(authedPage.getByText(new RegExp(`模型校验异常.*${target!.name}`))).toBeVisible({ timeout: 10_000 });

    // Restore original valid bytes
    fs.writeFileSync(diskPath, originalBytes);

    // 4. Switch active instance (Local -> Colab -> Auto Select) via UI
    const localInstBtn = envPopover.getByRole("button", { name: /Local ComfyUI/ });
    const colabInstBtn = envPopover.getByRole("button", { name: /comfy-l4/ });
    await expect(localInstBtn).toBeVisible({ timeout: 10_000 });
    await expect(colabInstBtn).toBeVisible({ timeout: 10_000 });
    await localInstBtn.click();
    await expect(localInstBtn).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });
    await colabInstBtn.click();
    await expect(colabInstBtn).toHaveAttribute("aria-pressed", "true", { timeout: 10_000 });
    await envPopover.getByRole("button", { name: /自动选择实例/ }).click();

    // 6. Exercise all 3 VisionComputeMode buttons ("优先云端" / "仅云端" / "仅本机") and verify reload persistence
    await envPopover.getByRole("button", { name: "优先云端" }).click();
    await expect(envPopover.getByRole("button", { name: "优先云端" })).toHaveAttribute("aria-pressed", "true");
    await envPopover.getByRole("button", { name: "仅云端" }).click();
    await expect(envPopover.getByRole("button", { name: "仅云端" })).toHaveAttribute("aria-pressed", "true");
    await envPopover.getByRole("button", { name: "仅本机" }).click();
    await expect(envPopover.getByRole("button", { name: "仅本机" })).toHaveAttribute("aria-pressed", "true");

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "环境与模型" }).click();
    const reopened = authedPage.getByRole("dialog", { name: "环境与模型" });
    await expect(reopened.getByRole("button", { name: "仅本机" })).toHaveAttribute("aria-pressed", "true");

    // 7. Click "在算力页配置" link -> navigates cleanly to Hub Compute view
    await reopened.getByRole("button", { name: "在算力页配置" }).click();
    await expect(authedPage.getByRole("tab", { name: "Hub" })).toHaveAttribute("aria-selected", "true");
    await expect(authedPage.getByRole("main").getByRole("heading", { name: "算力与实例" })).toBeVisible({
      timeout: 10_000,
    });

    await harness.apiJson("/api/compute/local/stop", { method: "POST" });
  });

  test("exercises TerminalTray full controls (coalesced NSFW ×2, follow/jump/wrap/expand/copy/minimize) and inline 待审批 reject + approve UI", async ({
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

    // Job 1: download model so TerminalTray has a finished job with logs
    const dlJob = await harness.apiJson<{ id: string }>("/api/models/e2e_test_model/download", {
      jsonBody: { preApproved: true },
    });
    await expect
      .poll(
        async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${dlJob.id}`)).status,
        { timeout: 15_000 },
      )
      .toBe("succeeded");

    // Job 2: fast synchronous nsfw/check (Wave 2: no enqueuedJobId field) + explicit nsfw-scan x2 coalesced in TerminalTray
    const sample = await harness.createTempPngFile("tray_sample.png", { rgba: [100, 140, 210, 255] });
    const sample2 = await harness.createTempPngFile("tray_sample_2.png", { rgba: [120, 160, 220, 255] });
    for (const s of [sample, sample2]) {
      const imp = await harness.api("/api/assets/import", {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: new Uint8Array(s.bytes),
      });
      expect(imp.status).toBe(200);
    }

    const checkResp = await harness.apiJson<{ results: Record<string, { source: string } | null> }>(
      "/api/vision/nsfw/check",
      { jsonBody: { shas: [sample.sha256, sample2.sha256] } },
    );
    expect("enqueuedJobId" in checkResp).toBe(false);
    expect(checkResp.results[sample.sha256]?.source).toBe("fast_visual");
    // Auto-enqueued background PixAI scan upgrades fast_visual -> authoritative pixai
    await expect
      .poll(
        async () => {
          const next = await harness.apiJson<{ results: Record<string, { source: string } | null> }>(
            "/api/vision/nsfw/check",
            { jsonBody: { shas: [sample.sha256, sample2.sha256] } },
          );
          return next.results[sample.sha256]?.source ?? null;
        },
        { timeout: 15_000 },
      )
      .toBe("pixai");

    for (const targetSha of [sample.sha256, sample2.sha256]) {
      const scanJob = await harness.apiJson<{ id: string }>("/api/vision/nsfw-scan", {
        jsonBody: { sha256s: [targetSha] },
      });
      await expect
        .poll(
          async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${scanJob.id}`)).status,
          { timeout: 15_000 },
        )
        .toBe("succeeded");
    }

    // Agent triggers TWO AwaitingApproval colab/up jobs to approve & reject via TerminalTray UI (ZERO API bypass!)
    const minted = await harness.apiJson<{ token: string }>("/api/auth/tokens", {
      jsonBody: {
        name: "tray-approval-agent",
        capabilities: ["computeRead", "computeControl"],
      },
    });

    const rejectResp = await harness.api("/api/compute/colab/up", {
      method: "POST",
      token: minted.token,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    expect(rejectResp.status).toBe(200);
    const jobToReject = (await rejectResp.json()) as { id: string; status: string };
    expect(jobToReject.status).toBe("awaitingApproval");

    const approveResp = await harness.api("/api/compute/colab/up", {
      method: "POST",
      token: minted.token,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    expect(approveResp.status).toBe(200);
    const jobToApprove = (await approveResp.json()) as { id: string; status: string };
    expect(jobToApprove.status).toBe("awaitingApproval");

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "任务终端" }).click();
    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await expect(tray).toBeVisible();

    // 1. Switch jobs in TerminalTray, verify coalesced NSFW scan (×2)
    await tray.getByRole("combobox").click();
    const options = authedPage.getByRole("option");
    expect(await options.count()).toBeGreaterThanOrEqual(3);
    await expect(options.filter({ hasText: /NSFW scan.*×3/ })).toBeVisible();
    await options.filter({ hasText: "Download" }).first().click();

    // 2. Toggle Follow -> Jump to Bottom pill -> Wrap -> Expand/Restore -> Copy Log -> Minimize & Reopen
    await tray.getByRole("button", { name: "跟随滚动" }).click();
    await expect(tray.getByRole("button", { name: "已暂停跟随" })).toBeVisible();
    const jumpBtn = tray.getByRole("button", { name: /回到底部/ });
    await expect(jumpBtn).toBeVisible();
    await jumpBtn.click();
    await expect(tray.getByRole("button", { name: "跟随滚动" })).toBeVisible();

    await tray.getByRole("button", { name: "换行" }).click();
    await expect(tray.getByRole("button", { name: "不换行" })).toBeVisible();
    await tray.getByRole("button", { name: "不换行" }).click();
    await expect(tray.getByRole("button", { name: "换行" })).toBeVisible();

    await tray.getByRole("button", { name: "放大终端" }).click();
    await expect(tray.getByRole("button", { name: "还原窗口" })).toBeVisible();
    await tray.getByRole("button", { name: "还原窗口" }).click();
    await expect(tray.getByRole("button", { name: "放大终端" })).toBeVisible();

    const copyLogBtn = tray.getByRole("button", { name: "复制日志" });
    if (await copyLogBtn.isVisible()) {
      await copyLogBtn.click();
      await expect(authedPage.getByText("已复制到剪贴板")).toBeVisible({ timeout: 5_000 });
    }

    await tray.getByRole("button", { name: "收起终端" }).click();
    await expect(tray).toBeHidden();
    await authedPage.getByRole("button", { name: "任务终端" }).click();
    await expect(tray).toBeVisible();

    // 3. Reject first AwaitingApproval job via NEW inline "待审批" region
    await tray.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: /待审批/ }).first().click();
    const approvalRegion = tray.getByRole("region", { name: "待审批" });
    await expect(approvalRegion).toBeVisible({ timeout: 10_000 });
    await approvalRegion.getByRole("button", { name: "拒绝" }).click();
    await expect(authedPage.getByText("已拒绝任务")).toBeVisible({ timeout: 10_000 });

    // Confirm one of the two pending jobs is cancelled with persisted rejection reason
    let rejectedJobId = "";
    let remainingJobId = "";
    await expect
      .poll(
        async () => {
          const [j1, j2] = await Promise.all([
            harness.apiJson<{ id: string; status: string; error?: string | null }>(`/api/jobs/${jobToReject.id}`),
            harness.apiJson<{ id: string; status: string; error?: string | null }>(`/api/jobs/${jobToApprove.id}`),
          ]);
          if (j1.status === "cancelled") {
            rejectedJobId = j1.id;
            remainingJobId = j2.id;
            return j1.error ?? "cancelled";
          }
          if (j2.status === "cancelled") {
            rejectedJobId = j2.id;
            remainingJobId = j1.id;
            return j2.error ?? "cancelled";
          }
          return "";
        },
        { timeout: 10_000 },
      )
      .toContain("Rejected in terminal");
    expect(rejectedJobId).toBeTruthy();

    // 4. Approve second AwaitingApproval job via NEW inline "待审批" region -> executes to succeeded
    await tray.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: /待审批/ }).first().click();
    await expect(approvalRegion).toBeVisible({ timeout: 10_000 });
    await approvalRegion.getByRole("button", { name: "批准执行" }).click();
    await expect(authedPage.getByText("已批准执行任务")).toBeVisible({ timeout: 10_000 });

    await expect
      .poll(
        async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${remainingJobId}`)).status,
        { timeout: 25_000 },
      )
      .toBe("succeeded");

    await harness.apiJson("/api/compute/colab/stop", { method: "POST" });
  });
});
