import path from "node:path";
import { expect, test } from "../src/fixtures.ts";
import type { WorkbenchE2EHarness } from "../src/harness.ts";

async function connectSimulatedColabComfy(harness: WorkbenchE2EHarness): Promise<string> {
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
  const tunnelUrl = `http://127.0.0.1:${harness.colabTunnelPort}`;
  await harness.apiJson("/api/compute/active", {
    method: "PUT",
    jsonBody: { url: tunnelUrl },
  });
  return tunnelUrl;
}

test.describe("02 Studio Prompts, Workflows, Generation & Batch", () => {
  test("manages collections, scenes, presets, bundles, dictionary autocomplete, lint warnings, and LLM suggestions", async ({
    harness,
    authedPage,
  }) => {
    await harness.apiJson("/api/studio/intelligence/llm-settings", {
      method: "PUT",
      jsonBody: {
        enabled: true,
        baseUrl: `${harness.mockExternal.baseUrl}/v1`,
        model: "gpt-sim-1",
        apiKey: "e2e-studio-llm-key",
      },
    });
    harness.mockExternal.expectedLlmApiKey = "e2e-studio-llm-key";

    // Create preset in PresetLibraryModal
    await authedPage.getByRole("button", { name: "基底预设" }).click();
    const presetDialog = authedPage.getByRole("dialog");
    await expect(presetDialog).toBeVisible();
    await presetDialog.getByRole("button", { name: "新建预设" }).click();
    await presetDialog.getByPlaceholder("例如 Illus VPred 通用底").fill("E2E Crisp Preset");
    await presetDialog.getByRole("button", { name: "保存预设" }).click();
    await expect(presetDialog.getByRole("button", { name: "E2E Crisp Preset" })).toBeVisible();
    await authedPage.keyboard.press("Escape");

    // Create collection & open collection settings to switch workflow
    await authedPage.getByRole("button", { name: "新建合集" }).click();
    await expect(authedPage.getByRole("button", { name: "合集设置" })).toBeVisible();
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    await colDialog.locator("#collection-settings-title").fill("E2E Generation Set");

    // Switch workflow between NoobAI-VPred-V1 and CunnyLite-EX-V1
    const workflowCombo = colDialog.getByRole("combobox").nth(1);
    await workflowCombo.click();
    await authedPage.getByRole("option", { name: /NoobAI/i }).click();
    await workflowCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();
    await expect(colDialog).toBeHidden();
    await expect(authedPage.getByRole("button", { name: /E2E Generation Set/ })).toBeVisible();

    // Add tags via ExpandableField -> QuickAddInput and trigger semantic lint conflict (1girl + solo + 2girls)
    await authedPage.getByRole("button", { name: /添加词条 · 角色神态/ }).click();
    const quickInput = authedPage.getByPlaceholder("输入英文或中文标签，逗号分隔多个，回车添加…").first();
    await quickInput.fill("1girl, solo, 2girls");
    await quickInput.press("Enter");
    await expect(authedPage.getByRole("button", { name: /\d+ 项异常|\d+ 处冲突/ })).toBeVisible();

    // Test LLM scene-to-tags suggestion
    await authedPage.getByText("配词与词典").click();
    await authedPage
      .getByPlaceholder("例如：黄昏夕阳下的少女，白衬衫配百褶短裙，站在天台逆光回头看向镜头，画面不要多余路人…")
      .fill("A girl in school uniform with blue eyes");
    await authedPage.getByRole("button", { name: "生成分组词条" }).click();
    await expect(authedPage.getByRole("button", { name: "一键导入当前场景" })).toBeVisible();
    await authedPage.getByRole("button", { name: "一键导入当前场景" }).click();

    // Export and import bundle round-trip
    await authedPage.getByRole("button", { name: "导入导出" }).click();
    const bundleDialog = authedPage.getByRole("dialog");
    const [download] = await Promise.all([
      authedPage.waitForEvent("download"),
      bundleDialog.getByRole("button", { name: "下载 Bundle JSON" }).click(),
    ]);
    const bundlePath = path.join(harness.tmpRoot, "exported_bundle.json");
    await download.saveAs(bundlePath);
    await bundleDialog.locator('input[type="file"]').setInputFiles(bundlePath);
    await expect(bundleDialog).toBeHidden();
  });

  test("stages input_assets, resolves server-assigned prompt_id via WS+SSE, handles cancel, and runs multi-scene batch", async ({
    harness,
    authedPage,
  }) => {
    await connectSimulatedColabComfy(harness);
    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await expect(authedPage.getByRole("button", { name: "环境与模型" })).toContainText("comfy-l4", { timeout: 15_000 });

    // Configure collection workflow explicitly to CunnyLite-EX-V1
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    const wfCombo = colDialog.getByRole("combobox").nth(1);
    await wfCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();
    await expect(colDialog).toBeHidden();

    // Upload a synthetic reference image into the first reference image dock slot
    const { filePath: refPng, sha256: refSha } = await harness.createTempPngFile("studio_ref.png", {
      rgba: [200, 90, 120, 255],
    });
    const dockFileInput = authedPage.locator('input[type="file"]').first();
    await Promise.all([
      authedPage.waitForResponse((resp) => resp.url().includes("/api/studio/") && resp.status() === 200),
      dockFileInput.setInputFiles(refPng),
    ]);
    await expect(authedPage.getByAltText(new RegExp(`wb_${refSha.slice(0, 12)}`))).toBeVisible({ timeout: 10_000 });

    // Exercise serverAssignedPromptId to prove ws_bridge alias mapping + input asset staging
    harness.mockComfy.mode = "serverAssignedPromptId";
    const generateBtn = authedPage.getByRole("button", { name: "生成图像" });
    await expect(generateBtn).toBeEnabled();
    await generateBtn.click();

    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 15_000 }).toBe(1);
    const sub = harness.mockComfy.submissions[0];
    expect(sub).toBeTruthy();
    expect(sub?.effectivePromptId).not.toBe(sub?.requestedPromptId);

    // Wait for completed output images in /api/runs?detail=true & PreviewStage
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<
            Array<{ summary: { submissionId: string; state: string }; outputs: Array<{ stage: string; filename: string }> }>
          >("/api/runs?detail=true");
          return runs[0]?.summary.state;
        },
        { timeout: 15_000 },
      )
      .toMatch(/completed|succeeded/);

    // Verify PreviewStage left waiting state and rendered base & final outputs
    await expect(authedPage.getByText("等待采样…")).toBeHidden();
    await expect(authedPage.getByRole("img", { name: "最终成品" }).first()).toBeVisible({ timeout: 10_000 });
    await expect(authedPage.getByRole("button", { name: /主图（放大前）/ })).toBeVisible();

    // Confirm input asset was uploaded onto MockComfyServer AND full RunParamsSnapshot + resolved instanceName persisted
    const runsList = await harness.apiJson<
      Array<{
        summary: { submissionId: string; instanceKind: string; instanceName: string };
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
            scheduler?: string | null;
          };
        };
        outputs: Array<{ stage: string; filename: string; assetSha256?: string | null }>;
      }>
    >("/api/runs?detail=true");
    const firstRun = runsList[0];
    expect(firstRun?.outputs.some((o) => o.stage === "final" || o.stage === "base")).toBe(true);
    expect(firstRun?.summary.instanceKind).toBe("colab");
    expect(firstRun?.summary.instanceName).toBe("Colab (comfy-l4)");
    expect(firstRun?.params.promptId).toBeTruthy();
    expect(typeof firstRun?.params.durationMs).toBe("number");
    expect(firstRun?.params.batchSize).toBe(1);
    expect(firstRun?.params.summary?.checkpoint).toBeTruthy();
    expect(firstRun?.params.summary?.steps).toBeGreaterThan(0);
    expect(firstRun?.params.summary?.cfg).toBeGreaterThan(0);
    expect(firstRun?.params.summary?.sampler).toBeTruthy();
    expect(firstRun?.params.summary?.width).toBeGreaterThan(0);
    expect(firstRun?.params.summary?.height).toBeGreaterThan(0);
    const promptNodes = Object.values(sub?.prompt ?? {}) as Array<{
      class_type?: string;
      inputs?: Record<string, unknown>;
    }>;
    const stagedLoadImages = promptNodes.filter(
      (node) =>
        node.class_type === "LoadImage" &&
        typeof node.inputs?.image === "string" &&
        harness.mockComfy.hasInputFile(node.inputs.image),
    );
    expect(stagedLoadImages.length).toBeGreaterThan(0);

    // Verify batchSize = 2 injects override into EmptyLatentImage and archives 2 distinct final outputs
    harness.mockComfy.mode = "normal";
    const batchToolbar = authedPage.getByRole("toolbar", { name: "批量" });
    await batchToolbar.getByRole("button", { name: "2", exact: true }).click();
    await generateBtn.click();
    await expect.poll(() => harness.mockComfy.submissions.length, { timeout: 15_000 }).toBe(2);
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<
            Array<{
              summary: { state: string };
              outputs: Array<{ stage: string; assetSha256?: string | null }>;
            }>
          >("/api/runs?detail=true");
          const latest = runs[0];
          const finals = latest?.outputs.filter((o) => o.stage === "final") ?? [];
          return latest?.summary.state === "succeeded" ? finals.length : 0;
        },
        { timeout: 15_000 },
      )
      .toBe(2);
    const batch2Runs = await harness.apiJson<
      Array<{
        params: { batchSize?: number };
        outputs: Array<{ stage: string; assetSha256?: string | null }>;
      }>
    >("/api/runs?detail=true");
    const batch2Finals = batch2Runs[0]?.outputs.filter((o) => o.stage === "final") ?? [];
    expect(batch2Finals).toHaveLength(2);
    expect(batch2Finals[0]?.assetSha256).not.toBe(batch2Finals[1]?.assetSha256);
    expect(batch2Runs[0]?.params.batchSize).toBe(2);
    await batchToolbar.getByRole("button", { name: "1", exact: true }).click();

    // Verify slow run cancellation via UI
    harness.mockComfy.mode = "slowCancellable";
    harness.mockComfy.slowDelayMs = 8_000;
    await generateBtn.click();
    const interruptBtn = authedPage.getByRole("button", { name: "中断生成" });
    await expect(interruptBtn).toBeVisible({ timeout: 10_000 });
    await interruptBtn.click();
    await expect
      .poll(
        async () => {
          const r = await harness.apiJson<Array<{ state: string }>>("/api/runs");
          return r[0]?.state;
        },
        { timeout: 10_000 },
      )
      .toMatch(/interrupted|cancelled/);

    // Multi-scene batch generation in normal mode
    harness.mockComfy.mode = "normal";
    await authedPage.getByRole("button", { name: "新建场景", exact: true }).click();
    await authedPage.getByRole("button", { name: "批量生成" }).click();
    const batchDialog = authedPage.getByRole("dialog");
    await expect(batchDialog).toBeVisible();
    const enqueueBtn = batchDialog.getByRole("button", { name: /将 2 个场景加入队列/ });
    await expect(enqueueBtn).toBeEnabled();
    await enqueueBtn.click();
    await expect(batchDialog.getByText("已完成 2/2 个场景")).toBeVisible({ timeout: 20_000 });
  });
});
