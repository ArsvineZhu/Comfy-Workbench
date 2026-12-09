import { expect, test } from "../src/fixtures.ts";
import type { WorkbenchE2EHarness } from "../src/harness.ts";

async function seedSimulatedColabTunnel(harness: WorkbenchE2EHarness): Promise<string> {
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
  return `http://127.0.0.1:${harness.colabTunnelPort}`;
}

test.describe("02 Studio Core Generation, Multi-Image Batch, Error Recovery & CollectionBatchDialog", () => {
  test("selects instance via StudioEnvironmentPopover, runs single/2x/4x batches, stage switch, interrupt, and error/WS recovery", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 400|status of 500|Failed to load resource/i);
    await seedSimulatedColabTunnel(harness);

    // Select active Colab instance through StudioEnvironmentPopover UI (no API bypass)
    const envTrigger = authedPage.getByRole("button", { name: "环境与模型" });
    await envTrigger.click();
    const envPopover = authedPage.getByRole("dialog", { name: "环境与模型" }).or(authedPage.locator('[role="dialog"]').first());
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    const colabBtn = envPopover.getByRole("button", { name: /Colab \(comfy-l4\)/ });
    await expect(colabBtn).toBeVisible({ timeout: 15_000 });
    await colabBtn.click();
    await expect(envTrigger).toContainText("comfy-l4", { timeout: 10_000 });
    await authedPage.keyboard.press("Escape");

    // Configure collection workflow explicitly to CunnyLite-EX-V1
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    const wfCombo = colDialog.getByRole("combobox").nth(1);
    await wfCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();
    await expect(colDialog).toBeHidden();

    // Upload synthetic reference image into the first reference image dock slot
    const { filePath: refPng, sha256: refSha } = await harness.createTempPngFile("studio_ref.png", {
      rgba: [200, 90, 120, 255],
    });
    const dockFileInput = authedPage.locator('input[type="file"]').first();
    await Promise.all([
      authedPage.waitForResponse((resp) => resp.url().includes("/api/studio/media/upload") && resp.status() === 200),
      dockFileInput.setInputFiles(refPng),
    ]);
    await expect(authedPage.getByAltText(new RegExp(`wb_${refSha.slice(0, 12)}`))).toBeVisible({ timeout: 10_000 });

    // Single generation (batchSize = 1) with serverAssignedPromptId
    harness.mockComfy.mode = "serverAssignedPromptId";
    const generateBtn = authedPage.getByRole("button", { name: "生成图像" });
    await expect(generateBtn).toBeEnabled();
    await generateBtn.click();

    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 15_000 }).toBe(1);
    const sub = harness.mockComfy.submissions[0];
    expect(sub?.effectivePromptId).not.toBe(sub?.requestedPromptId);

    await expect(authedPage.getByText("等待采样…")).toBeHidden({ timeout: 15_000 });
    await expect(authedPage.getByRole("img", { name: "最终成品" }).first()).toBeVisible({ timeout: 15_000 });

    // Switch output stage thumbnail to 主图（放大前）and back to 最终成品
    const baseStageBtn = authedPage.getByRole("button", { name: /主图（放大前）/ }).first();
    await expect(baseStageBtn).toBeVisible();
    await baseStageBtn.click();
    await expect(baseStageBtn).toHaveAttribute("aria-pressed", "true");
    const finalStageBtn = authedPage.getByRole("button", { name: /最终成品/ }).first();
    await finalStageBtn.click();
    await expect(finalStageBtn).toHaveAttribute("aria-pressed", "true");

    // Verify full persisted RunParamsSnapshot, instanceName, and staged LoadImage input
    const runsList = await harness.apiJson<
      Array<{
        summary: { submissionId: string; instanceKind: string; instanceName: string; state: string };
        params: {
          promptId?: string;
          batchSize?: number;
          durationMs?: number | null;
          seedUsed?: number | null;
          summary?: {
            checkpoint?: string | null;
            width?: number | null;
            height?: number | null;
            steps?: number | null;
            cfg?: number | null;
            sampler?: string | null;
          };
        };
        outputs: Array<{ stage: string; assetSha256?: string | null }>;
      }>
    >("/api/runs?detail=true");
    const firstRun = runsList[0];
    expect(firstRun?.summary.state).toBe("succeeded");
    expect(firstRun?.summary.instanceKind).toBe("colab");
    expect(firstRun?.summary.instanceName).toBe("Colab (comfy-l4)");
    expect(firstRun?.params.batchSize).toBe(1);
    expect(firstRun?.params.promptId).toBeTruthy();
    expect(firstRun?.params.summary?.checkpoint).toBeTruthy();
    expect(firstRun?.params.summary?.steps).toBeGreaterThan(0);
    expect(firstRun?.params.summary?.cfg).toBeGreaterThan(0);

    const promptNodes = Object.values(sub?.prompt ?? {}) as Array<{
      class_type?: string;
      inputs?: Record<string, unknown>;
    }>;
    expect(
      promptNodes.some(
        (node) =>
          node.class_type === "LoadImage" &&
          typeof node.inputs?.image === "string" &&
          harness.mockComfy.hasInputFile(node.inputs.image),
      ),
    ).toBe(true);

    // batchSize = 2 -> 2 distinct archived final outputs
    harness.mockComfy.mode = "normal";
    const batchToolbar = authedPage.getByRole("toolbar", { name: "批量" });
    await batchToolbar.getByRole("button", { name: "2", exact: true }).click();
    await generateBtn.click();
    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 15_000 }).toBe(2);
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ summary: { state: string }; outputs: Array<{ stage: string; assetSha256?: string | null }> }>>("/api/runs?detail=true");
          const latest = runs[0];
          const finals = latest?.outputs.filter((o) => o.stage === "final") ?? [];
          return latest?.summary.state === "succeeded" ? new Set(finals.map((f) => f.assetSha256)).size : 0;
        },
        { timeout: 15_000 },
      )
      .toBe(2);

    // batchSize = 4 -> 4 distinct archived final outputs
    await batchToolbar.getByRole("button", { name: "4", exact: true }).click();
    await generateBtn.click();
    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 15_000 }).toBe(3);
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ summary: { state: string }; outputs: Array<{ stage: string; assetSha256?: string | null }> }>>("/api/runs?detail=true");
          const latest = runs[0];
          const finals = latest?.outputs.filter((o) => o.stage === "final") ?? [];
          return latest?.summary.state === "succeeded" ? new Set(finals.map((f) => f.assetSha256)).size : 0;
        },
        { timeout: 20_000 },
      )
      .toBe(4);
    await batchToolbar.getByRole("button", { name: "1", exact: true }).click();
  });

  test("handles slow interrupt, HTTP 400 nodeErrors, execution_error, and dropWsMidRun recovery via UI", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 400|status of 500|Failed to load resource/i);
    await seedSimulatedColabTunnel(harness);

    const envTrigger = authedPage.getByRole("button", { name: "环境与模型" });
    await envTrigger.click();
    const envPopover = authedPage.getByRole("dialog", { name: "环境与模型" }).or(authedPage.locator('[role="dialog"]').first());
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    await envPopover.getByRole("button", { name: /Colab \(comfy-l4\)/ }).click();
    await expect(envTrigger).toContainText("comfy-l4", { timeout: 10_000 });
    await authedPage.keyboard.press("Escape");
    const switchedToast = authedPage.getByRole("status").filter({ hasText: "已切换后端" });
    if (await switchedToast.isVisible()) {
      await switchedToast.getByRole("button", { name: "关闭" }).click();
    }

    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    const wfCombo = colDialog.getByRole("combobox").nth(1);
    await wfCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();

    const generateBtn = authedPage.getByRole("button", { name: "生成图像" });

    // Slow run interrupt + cancel via UI
    harness.mockComfy.mode = "slowCancellable";
    harness.mockComfy.slowDelayMs = 8_000;
    await generateBtn.click();
    const interruptBtn = authedPage.getByRole("button", { name: "中断生成" });
    await expect(interruptBtn).toBeVisible({ timeout: 10_000 });
    await interruptBtn.click();
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ state: string }>>("/api/runs");
          return runs[0]?.state;
        },
        { timeout: 10_000 },
      )
      .toMatch(/interrupted|cancelled/);
    await expect(generateBtn).toBeVisible({ timeout: 10_000 });

    // mockComfy.mode = "nodeErrors" -> HTTP 400 validation error banner
    harness.mockComfy.mode = "nodeErrors";
    await generateBtn.click();
    const nodeErrAlert = authedPage.getByRole("alert");
    await expect(nodeErrAlert).toBeVisible({ timeout: 10_000 });
    await expect(nodeErrAlert).toContainText(/ckpt_name|validation|node|失败|错误/i);
    await nodeErrAlert.getByRole("button", { name: "关闭" }).click();

    // mockComfy.mode = "error" -> ComfyUI runtime execution_error banner
    harness.mockComfy.mode = "error";
    await generateBtn.click();
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ state: string }>>("/api/runs");
          return runs[0]?.state;
        },
        { timeout: 15_000 },
      )
      .toBe("failed");
    const execErrAlert = authedPage.getByRole("alert");
    await expect(execErrAlert).toBeVisible({ timeout: 10_000 });
    await execErrAlert.getByRole("button", { name: "关闭" }).click();

    // mockComfy.mode = "dropWsMidRun" -> drops WS mid-run and still recovers via polling to succeeded
    harness.mockComfy.mode = "dropWsMidRun";
    const beforeDropCount = harness.mockComfy.submissions.length;
    await generateBtn.click();
    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 15_000 }).toBe(beforeDropCount + 1);
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ state: string }>>("/api/runs");
          return runs[0]?.state;
        },
        { timeout: 20_000 },
      )
      .toBe("succeeded");
  });

  test("exercises CollectionBatchDialog selection, expectedOutputs/archivedOutputs progress, refresh, cancel, and batch history selector", async ({
    harness,
    authedPage,
  }) => {
    await seedSimulatedColabTunnel(harness);

    // Select active instance via StudioEnvironmentPopover UI
    const envTrigger = authedPage.getByRole("button", { name: "环境与模型" });
    await envTrigger.click();
    const envPopover = authedPage.getByRole("dialog", { name: "环境与模型" }).or(authedPage.locator('[role="dialog"]').first());
    await envPopover.getByRole("button", { name: "刷新状态" }).click();
    await envPopover.getByRole("button", { name: /Colab \(comfy-l4\)/ }).click();
    await expect(envTrigger).toContainText("comfy-l4", { timeout: 10_000 });
    await authedPage.keyboard.press("Escape");
    const switchedToast = authedPage.getByRole("status").filter({ hasText: "已切换后端" });
    if (await switchedToast.isVisible()) {
      await switchedToast.getByRole("button", { name: "关闭" }).click();
    }

    // Ensure collection has 2 scenes and explicit CunnyLite-EX-V1 workflow
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    const wfCombo = colDialog.getByRole("combobox").nth(1);
    await wfCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();

    await authedPage.getByRole("button", { name: "新建场景", exact: true }).click();
    await authedPage.getByRole("button", { name: "批量生成" }).click();
    const batchDialog = authedPage.getByRole("dialog");
    await expect(batchDialog).toBeVisible();

    // Scene selection controls: Clear -> Select All -> toggle single checkbox -> re-check
    const checkboxes = batchDialog.locator('input[type="checkbox"]');
    await expect(checkboxes).toHaveCount(2);
    await batchDialog.getByRole("button", { name: "清空选择" }).click();
    await expect(batchDialog.getByRole("button", { name: /将 0 个场景加入队列/ })).toBeDisabled();
    await batchDialog.getByRole("button", { name: "全选" }).click();
    await expect(batchDialog.getByRole("button", { name: /将 2 个场景加入队列/ })).toBeEnabled();

    await checkboxes.first().uncheck();
    await expect(batchDialog.getByRole("button", { name: /将 1 个场景加入队列/ })).toBeEnabled();
    await checkboxes.first().check();

    // Enqueue 2 scenes in normal mode & verify real expectedOutputs/archivedOutputs progress + Refresh queue
    harness.mockComfy.mode = "normal";
    await batchDialog.getByRole("button", { name: /将 2 个场景加入队列/ }).click();
    await expect(batchDialog.getByText("已完成 2/2 个场景")).toBeVisible({ timeout: 25_000 });
    await expect(batchDialog.getByText(/已回传 \d+\/\d+ 张图/).first()).toBeVisible();

    const queueSection = batchDialog.getByRole("region", { name: "生成队列" });
    await queueSection.getByRole("button", { name: "刷新状态" }).click();

    // Enqueue a second slow batch, cancel it via UI, and inspect batch history <select>
    harness.mockComfy.mode = "slowCancellable";
    harness.mockComfy.slowDelayMs = 8_000;
    await batchDialog.getByRole("button", { name: /将 2 个场景加入队列/ }).click();
    const cancelBatchBtn = batchDialog.getByRole("button", { name: "取消批次" });
    await expect(cancelBatchBtn).toBeVisible({ timeout: 10_000 });
    await cancelBatchBtn.click();
    await expect(batchDialog.getByText(/正在取消|已取消/).first()).toBeVisible({ timeout: 15_000 });

    // Switch between the 2 batches using the batch history <select>
    const historySelect = batchDialog.getByRole("combobox", { name: "选择批次" });
    await expect(historySelect.locator("option")).toHaveCount(2, { timeout: 10_000 });
    const secondOptionValue = await historySelect.locator("option").nth(1).getAttribute("value");
    expect(secondOptionValue).toBeTruthy();
    await historySelect.selectOption(secondOptionValue ?? "");
    await expect(batchDialog.getByText("已完成 2/2 个场景")).toBeVisible();
  });
});
