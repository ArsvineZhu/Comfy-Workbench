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

test.describe("06 Models Inventory, SHA-256 Download, TerminalTray & Job Approval", () => {
  test("downloads and SHA-256 verifies model from mock HTTP endpoint and persists VisionComputeMode", async ({
    harness,
    authedPage,
  }) => {
    const initialInv = await harness.apiJson<ModelInventoryDto>("/api/models");
    const target = initialInv.entries.find((m) => m.id === "e2e_test_model");
    expect(target).toBeTruthy();
    expect(target?.status).toBe("MISSING");
    expect(target?.expectedBytes).toBe(harness.testModelArtifact.bytes);
    expect(target?.expectedSha256).toBe(harness.testModelArtifact.sha256);

    await authedPage.getByRole("button", { name: "环境与模型" }).click();
    const envPopover = authedPage.getByRole("dialog", { name: "环境与模型" });
    await expect(envPopover).toBeVisible();

    const modelRow = envPopover
      .locator("div")
      .filter({ hasText: target!.name })
      .filter({ has: authedPage.getByRole("button", { name: "下载" }) })
      .last();
    await expect(modelRow).toBeVisible();
    await modelRow.getByRole("button", { name: "下载" }).click();

    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "modelDownload")?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("succeeded");

    const diskPath = path.join(harness.modelsRoot, target!.subDest, target!.saveAs);
    expect(fs.existsSync(diskPath)).toBe(true);
    expect(fs.statSync(diskPath).size).toBe(harness.testModelArtifact.bytes);

    const verified = await harness.apiJson<ModelEntryDto>("/api/models/e2e_test_model/verify", {
      method: "POST",
    });
    expect(verified.status).toBe("OK");
    expect(verified.actualBytes).toBe(harness.testModelArtifact.bytes);
    expect(verified.actualSha256).toBe(harness.testModelArtifact.sha256);

    await expect(envPopover.getByText("已就绪").first()).toBeVisible({ timeout: 10_000 });

    // Switch default VisionComputeMode in popover and verify reload persistence
    await envPopover.getByRole("button", { name: "仅本机" }).click();
    await expect(envPopover.getByRole("button", { name: "仅本机" })).toHaveAttribute("aria-pressed", "true");

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "环境与模型" }).click();
    const reopened = authedPage.getByRole("dialog", { name: "环境与模型" });
    await expect(reopened.getByRole("button", { name: "仅本机" })).toHaveAttribute("aria-pressed", "true");
  });

  test("switches jobs in TerminalTray, toggles wrap/follow/expand, and rejects/approves AwaitingApproval jobs", async ({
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

    // Job 1: download model via API so TerminalTray has a finished job with logs
    const dlJob = await harness.apiJson<{ id: string }>("/api/models/e2e_test_model/download", {
      jsonBody: { preApproved: true },
    });
    await expect
      .poll(
        async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${dlJob.id}`)).status,
        { timeout: 15_000 },
      )
      .toBe("succeeded");

    // Job 2: fast synchronous nsfw/check must NOT spawn background visionNsfwScan jobs,
    // while explicit /api/vision/nsfw-scan jobs run PixAI and coalesce duplicates in TerminalTray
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

    const beforeCheckJobs = await harness.apiJson<Array<{ id: string; kind: string }>>("/api/jobs?limit=20");
    const checkResp = await harness.apiJson<{ results: Record<string, { source: string }>; enqueuedJobId?: string | null }>(
      "/api/vision/nsfw/check",
      { jsonBody: { shas: [sample.sha256, sample2.sha256] } },
    );
    expect(checkResp.enqueuedJobId ?? null).toBeNull();
    expect(checkResp.results[sample.sha256]?.source).toBeTruthy();
    const afterCheckJobs = await harness.apiJson<Array<{ id: string; kind: string }>>("/api/jobs?limit=20");
    expect(afterCheckJobs.length).toBe(beforeCheckJobs.length);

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

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "任务终端" }).click();
    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await expect(tray).toBeVisible();

    // Switch between jobs in TerminalTray and verify coalesced NSFW scan (×2)
    await tray.getByRole("combobox").click();
    const options = authedPage.getByRole("option");
    expect(await options.count()).toBeGreaterThanOrEqual(2);
    await expect(options.filter({ hasText: /NSFW scan.*×2/ })).toBeVisible();
    await options.filter({ hasText: "Download" }).first().click();

    // Toggle Follow scroll / Wrap / Expand / Restore
    await tray.getByRole("button", { name: "跟随滚动" }).click();
    await expect(tray.getByRole("button", { name: "已暂停跟随" })).toBeVisible();
    await tray.getByRole("button", { name: "已暂停跟随" }).click();
    await expect(tray.getByRole("button", { name: "跟随滚动" })).toBeVisible();

    await tray.getByRole("button", { name: "换行" }).click();
    await expect(tray.getByRole("button", { name: "不换行" })).toBeVisible();
    await tray.getByRole("button", { name: "不换行" }).click();
    await expect(tray.getByRole("button", { name: "换行" })).toBeVisible();

    await tray.getByRole("button", { name: "放大终端" }).click();
    await expect(tray.getByRole("button", { name: "还原窗口" })).toBeVisible();
    await tray.getByRole("button", { name: "还原窗口" }).click();
    await expect(tray.getByRole("button", { name: "放大终端" })).toBeVisible();

    // Agent triggers two AwaitingApproval colab/up jobs: reject one, approve the other -> executes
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

    const rejected = await harness.apiJson<{ status: string }>(`/api/jobs/${jobToReject.id}/approve`, {
      jsonBody: { approved: false, reason: "e2e reject" },
    });
    expect(rejected.status).toBe("cancelled");

    const approveResp = await harness.api("/api/compute/colab/up", {
      method: "POST",
      token: minted.token,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    expect(approveResp.status).toBe(200);
    const jobToApprove = (await approveResp.json()) as { id: string; status: string };
    expect(jobToApprove.status).toBe("awaitingApproval");

    const approved = await harness.apiJson<{ status: string }>(`/api/jobs/${jobToApprove.id}/approve`, {
      jsonBody: { approved: true },
    });
    expect(["queued", "running", "succeeded"]).toContain(approved.status);

    await expect
      .poll(
        async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${jobToApprove.id}`)).status,
        { timeout: 20_000 },
      )
      .toBe("succeeded");

    await harness.apiJson("/api/compute/colab/stop", { method: "POST" });
  });
});
