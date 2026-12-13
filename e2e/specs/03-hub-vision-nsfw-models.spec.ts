import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "../src/fixtures.ts";

test.describe("03 Hub Vision, NSFW Immutability, Models SHA-256 & TerminalTray", () => {
  test("exercises Vision analyze, CV colors, crash recovery, NSFW pixai immutability, model verify, and TerminalTray approval", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 500|Failed to load resource/i);
    errorAllowlist.allowHttpStatus5xx.push(/\/api\/vision\//);

    await harness.updateSimState({
      cvStrictColors: true,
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

    // 1. Hub Vision: upload multi-color + NSFW PNG images, analyze locally, verify CV colors & watermarks
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    const main = authedPage.getByRole("main");

    const multiImg = await harness.createTaggedPngFile("vision_multi.png", {
      width: 128,
      height: 128,
      bands: [
        [220, 40, 40, 255],
        [40, 190, 60, 255],
        [40, 80, 230, 255],
      ],
      layout: "vertical",
      watermarkMode: "multi",
    });
    const nsfwImg = await harness.createTaggedPngFile("vision_nsfw.png", {
      rgba: [230, 60, 100, 255],
      nsfw: true,
    });

    const [chooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await chooser.setFiles(multiImg.filePath);
    await expect(main.getByRole("button", { name: "分析图像" })).toBeVisible({ timeout: 8_000 });

    const computeSelect = main.getByRole("combobox").last();
    await computeSelect.click();
    await authedPage.getByRole("option", { name: "强制本机推理" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();

    await expect(main.getByText("1girl")).toBeVisible({ timeout: 12_000 });
    await expect(main.getByRole("button", { name: "#dc2828", exact: true })).toBeVisible();
    await expect(main.getByText("发现 3 处候选区域")).toBeVisible();
    await main.getByRole("button", { name: "全部加入" }).click();
    await main.getByRole("button", { name: "保存区域" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已保存水印区域" })).toBeVisible();

    // 2. Crash injection on subject_mask (fresh uncached image) + cloud partial-failure fallback recovery
    const crashImg = await harness.createTaggedPngFile("vision_crash.png", { rgba: [80, 120, 210, 255] });
    const [crashChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await crashChooser.setFiles(crashImg.filePath);
    await expect(main.getByAltText(crashImg.sha256)).toBeVisible();

    await harness.updateSimState({ injectCrashMethod: "subject_mask", crashVisionStderr: "simulated u2net crash" });
    await main.getByRole("button", { name: "分析图像" }).click();
    await expect(
      authedPage.locator('[role="alert"]').filter({ hasText: /分析失败|Analysis failed|subject_mask|失败/i }).first(),
    ).toBeVisible({ timeout: 10_000 });

    await harness.updateSimState({ injectCrashMethod: null, visionBatchPartialFail: [crashImg.sha256] });
    await computeSelect.click();
    await authedPage.getByRole("option", { name: "自动优先云端" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: /已更新/ })).toBeVisible({ timeout: 12_000 });

    // 3. NSFW PixAI scan immutability + SafeImage blur & header reveal
    const [nsfwChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await nsfwChooser.setFiles(nsfwImg.filePath);
    await expect(main.getByAltText(nsfwImg.sha256)).toBeVisible();

    const scanJob = await harness.apiJson<{ id: string }>("/api/vision/nsfw-scan", {
      jsonBody: { sha256s: [nsfwImg.sha256] },
    });
    await expect
      .poll(async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${scanJob.id}`)).status, { timeout: 10_000 })
      .toBe("succeeded");

    const checkResp = await harness.apiJson<{ results: Record<string, { isNsfw: boolean; source: string } | null> }>(
      "/api/vision/nsfw/check",
      { jsonBody: { shas: [nsfwImg.sha256] } },
    );
    expect(checkResp.results[nsfwImg.sha256]?.isNsfw).toBe(true);
    expect(checkResp.results[nsfwImg.sha256]?.source).toBe("pixai");
    await expect(authedPage.getByText("此图片可能包含敏感内容").first()).toBeVisible();
    await authedPage.getByRole("button", { name: "显示 NSFW 内容" }).click();
    await expect(authedPage.getByText("此图片可能包含敏感内容")).toHaveCount(0);

    // 4. Models inventory: corrupt SHA fails -> clean download succeeds -> disk tamper detected by UI verify
    const inv = await harness.apiJson<{ entries: Array<{ id: string; name: string; subDest: string; saveAs: string }> }>("/api/models");
    const target = inv.entries.find((m) => m.id === "e2e_test_model")!;
    expect(target).toBeTruthy();

    await authedPage.getByRole("button", { name: "环境与模型" }).click();
    const envPopover = authedPage
      .getByRole("dialog", { name: "环境与模型" })
      .or(authedPage.locator('[role="dialog"]').first());
    const row = () => envPopover.locator("div").filter({ hasText: target.name }).filter({ has: authedPage.getByRole("button", { name: "下载" }) }).last();

    harness.mockExternal.modelCorruptSha = true;
    await row().getByRole("button", { name: "下载" }).click();
    await expect
      .poll(async () => (await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5")).find((j) => j.kind === "modelDownload")?.status, { timeout: 10_000 })
      .toBe("failed");

    harness.mockExternal.modelCorruptSha = false;
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    await row().getByRole("button", { name: "下载" }).click();
    await expect
      .poll(async () => (await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5")).find((j) => j.kind === "modelDownload")?.status, { timeout: 10_000 })
      .toBe("succeeded");

    const diskPath = path.join(harness.modelsRoot, target.subDest, target.saveAs);
    const origBytes = fs.readFileSync(diskPath);
    const tampered = Buffer.from(origBytes);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    fs.writeFileSync(diskPath, tampered);

    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    const verifyBtn = envPopover.getByRole("button", { name: `校验模型 ${target.name}` });
    await verifyBtn.click();
    await expect(authedPage.getByText(new RegExp(`模型校验异常.*${target.name}`))).toBeVisible({ timeout: 8_000 });
    fs.writeFileSync(diskPath, origBytes);
    await authedPage.keyboard.press("Escape");

    // 5. TerminalTray inline AwaitingApproval reject + approve UI
    const minted = await harness.apiJson<{ token: string }>("/api/auth/tokens", {
      jsonBody: { name: "tray-agent", capabilities: ["computeRead", "computeControl"] },
    });
    const jReject = await harness.apiJson<{ id: string; status: string }>("/api/compute/colab/up", {
      token: minted.token,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    const jApprove = await harness.apiJson<{ id: string; status: string }>("/api/compute/colab/up", {
      token: minted.token,
      jsonBody: { session: "comfy-l4", gpu: "L4" },
    });
    expect(jReject.status).toBe("awaitingApproval");
    expect(jApprove.status).toBe("awaitingApproval");

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "任务终端" }).click();
    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await tray.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: /待审批/ }).last().click();
    const approval = tray.getByRole("region", { name: "待审批" });
    await approval.getByRole("button", { name: "拒绝" }).click();
    await expect(authedPage.getByText("已拒绝任务")).toBeVisible();

    await tray.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: /待审批/ }).first().click();
    await approval.getByRole("button", { name: "批准执行" }).click();
    await expect
      .poll(async () => {
        const [a, b] = await Promise.all([
          harness.apiJson<{ status: string }>(`/api/jobs/${jReject.id}`),
          harness.apiJson<{ status: string }>(`/api/jobs/${jApprove.id}`),
        ]);
        return [a.status, b.status].sort().join(",");
      }, { timeout: 15_000 })
      .toBe("cancelled,succeeded");
  });
});
