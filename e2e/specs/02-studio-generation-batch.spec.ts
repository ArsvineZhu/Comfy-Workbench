import { expect, test } from "../src/fixtures.ts";
import type { WorkbenchE2EHarness } from "../src/harness.ts";

async function seedColabTunnel(harness: WorkbenchE2EHarness): Promise<void> {
  await harness.updateSimState({
    authenticated: true,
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
  await harness.apiJson("/api/compute/colab/tunnel", {
    jsonBody: { session: "comfy-l4", localPort: harness.colabTunnelPort },
  });
}

test.describe("02 Studio Generation, Error/WS Recovery, Batch & Run History Loop", () => {
  test("runs Studio generation, 2x batch, interrupt/error/WS recovery, CollectionBatchDialog, and RunHistory reopen", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 400|status of 500|Failed to load resource/i);
    await seedColabTunnel(harness);

    // 1. Select Colab instance via StudioEnvironmentPopover UI
    const envTrigger = authedPage.getByRole("button", { name: "环境与模型" });
    await envTrigger.click();
    const envPopover = authedPage
      .getByRole("dialog", { name: "环境与模型" })
      .or(authedPage.locator('[role="dialog"]').first());
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    const colabBtn = envPopover.getByRole("button", { name: /Colab \(comfy-l4\)/ });
    await expect(colabBtn).toBeVisible({ timeout: 10_000 });
    await colabBtn.click();
    await expect(envTrigger).toContainText("comfy-l4", { timeout: 10_000 });
    await authedPage.keyboard.press("Escape");

    // Select CunnyLite-EX-V1 workflow
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    await colDialog.getByRole("combobox").nth(1).click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();

    // Upload reference image into dock slot
    const { filePath: refPng, sha256: refSha } = await harness.createTempPngFile("studio_ref.png", {
      rgba: [200, 90, 120, 255],
    });
    await Promise.all([
      authedPage.waitForResponse((r) => r.url().includes("/api/studio/media/upload") && r.status() === 200),
      authedPage.locator('input[type="file"]').first().setInputFiles(refPng),
    ]);
    await expect(authedPage.getByAltText(new RegExp(refSha.slice(0, 12)))).toBeVisible();

    // 2. Single generation (serverAssignedPromptId) + 2x batch
    harness.mockComfy.mode = "serverAssignedPromptId";
    const generateBtn = authedPage.getByRole("button", { name: "生成图像" });
    await generateBtn.click();
    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 10_000 }).toBe(1);
    const sub = harness.mockComfy.submissions[0];
    expect(sub?.effectivePromptId).not.toBe(sub?.requestedPromptId);
    await expect(authedPage.getByRole("img", { name: "最终成品" }).first()).toBeVisible({ timeout: 10_000 });

    const promptNodes = Object.values(sub?.prompt ?? {}) as Array<{ class_type?: string; inputs?: Record<string, unknown> }>;
    expect(
      promptNodes.some(
        (n) => n.class_type === "LoadImage" && typeof n.inputs?.image === "string" && harness.mockComfy.hasInputFile(n.inputs.image),
      ),
    ).toBe(true);

    harness.mockComfy.mode = "normal";
    const batchToolbar = authedPage.getByRole("toolbar", { name: "批量" });
    await batchToolbar.getByRole("button", { name: "2", exact: true }).click();
    await generateBtn.click();
    await expect
      .poll(async () => {
        const runs = await harness.apiJson<Array<{ summary: { state: string }; outputs: Array<{ stage: string; assetSha256?: string | null }> }>>("/api/runs?detail=true");
        const finals = runs[0]?.outputs.filter((o) => o.stage === "final") ?? [];
        return runs[0]?.summary.state === "succeeded" ? new Set(finals.map((f) => f.assetSha256)).size : 0;
      }, { timeout: 12_000 })
      .toBe(2);
    await batchToolbar.getByRole("button", { name: "1", exact: true }).click();

    // 3. Interrupt + nodeErrors + execution_error + dropWsMidRun recovery (fast 1s slowDelay)
    harness.mockComfy.mode = "slowCancellable";
    harness.mockComfy.slowDelayMs = 1_200;
    await generateBtn.click();
    const interruptBtn = authedPage.getByRole("button", { name: "中断生成" });
    await expect(interruptBtn).toBeVisible({ timeout: 8_000 });
    await interruptBtn.click();
    await expect
      .poll(async () => (await harness.apiJson<Array<{ state: string }>>("/api/runs"))[0]?.state, { timeout: 8_000 })
      .toMatch(/interrupted|cancelled/);

    harness.mockComfy.mode = "nodeErrors";
    await generateBtn.click();
    const alertBanner = authedPage.getByRole("alert");
    await expect(alertBanner).toBeVisible({ timeout: 8_000 });
    await alertBanner.getByRole("button", { name: "关闭" }).click();

    harness.mockComfy.mode = "dropWsMidRun";
    const beforeDrop = harness.mockComfy.submissions.length;
    await generateBtn.click();
    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 10_000 }).toBe(beforeDrop + 1);
    await expect
      .poll(async () => (await harness.apiJson<Array<{ state: string }>>("/api/runs"))[0]?.state, { timeout: 12_000 })
      .toBe("succeeded");

    // 4. CollectionBatchDialog: create second scene, enqueue 2 scenes, verify 2/2 completed
    await authedPage.getByRole("button", { name: "新建场景", exact: true }).click();
    await authedPage.getByRole("button", { name: "批量生成" }).click();
    const batchDialog = authedPage.getByRole("dialog");
    harness.mockComfy.mode = "normal";
    await batchDialog.getByRole("button", { name: /将 2 个场景加入队列/ }).click();
    await expect(batchDialog.getByText("已完成 2/2 个场景")).toBeVisible({ timeout: 15_000 });
    await authedPage.keyboard.press("Escape");

    // 5. Run History -> Open in Studio
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "运行历史" }).click();
    const main = authedPage.getByRole("main");
    await expect(main.getByRole("button", { name: "在 Studio 中打开" })).toBeVisible({ timeout: 10_000 });
    await main.getByRole("button", { name: "在 Studio 中打开" }).click();
    await expect(authedPage.getByRole("tab", { name: "Studio" })).toHaveAttribute("aria-selected", "true");
  });
});
