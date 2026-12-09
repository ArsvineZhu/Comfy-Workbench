import { expect, test } from "../src/fixtures.ts";

test.describe("04 Hub Run History & LoRA Studio Full Pipeline", () => {
  test("searches, reopens in Studio, and deletes archived runs in Run History", async ({
    harness,
    authedPage,
  }) => {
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
    await harness.apiJson("/api/compute/active", { method: "PUT", jsonBody: { url: tunnelUrl } });

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await expect(authedPage.getByRole("button", { name: "环境与模型" })).toContainText("comfy-l4", { timeout: 15_000 });

    await authedPage.getByRole("button", { name: "生成图像" }).click();
    await expect
      .poll(async () => {
        const runs = await harness.apiJson<Array<{ submissionId: string; state: string }>>("/api/runs");
        return runs[0]?.state;
      }, { timeout: 15_000 })
      .toMatch(/completed|succeeded/);

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "运行历史" }).click();
    const main = authedPage.getByRole("main");

    await expect(main.getByText(/默认创作合集/).first()).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText(/comfy-l4/).first()).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("生成参数档案").first()).toBeVisible();
    await expect(main.getByText(/euler_ancestral/).first()).toBeVisible();

    const searchInput = main.getByPlaceholder("搜索标题、工作流、实例或提示词");
    await searchInput.fill("CunnyLite");
    await expect(main.getByRole("button", { name: "在 Studio 中打开" })).toBeVisible();
    await searchInput.fill("no-match-xyz");
    await expect(main.getByRole("button", { name: "在 Studio 中打开" })).toHaveCount(0);
    await searchInput.fill("");

    // Reopen in Studio
    await main.getByRole("button", { name: "在 Studio 中打开" }).click();
    await expect(authedPage.getByRole("tab", { name: "Studio" })).toHaveAttribute("aria-selected", "true");

    // Back to Run History and delete run archive
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "运行历史" }).click();
    const openInStudioBtn = main.getByRole("button", { name: "在 Studio 中打开" });
    await openInStudioBtn.locator("..").locator("button").last().click();

    const confirmDialog = authedPage.getByRole("dialog");
    await expect(confirmDialog.getByText("确认删除运行记录？")).toBeVisible();
    await confirmDialog.getByRole("button", { name: "删除" }).click();
    await expect(main.getByText(/尚无归档运行记录/)).toBeVisible({ timeout: 10_000 });
  });

  test("creates LoRA project, imports assets, scans watermarks, audits, prepares, and completes Colab LoRA train/deploy/attach", async ({
    harness,
    authedPage,
  }) => {
    const sample1 = await harness.createTempPngFile("lora_sample_1.png", { width: 768, height: 768, rgba: [80, 140, 210, 255] });
    const sample2 = await harness.createTempPngFile("lora_sample_2.png", { width: 768, height: 768, rgba: [232, 190, 170, 255] });

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "LoRA 工坊" }).click();
    const main = authedPage.getByRole("main");

    // 1. Create LoRA project via UI
    await main.getByRole("button", { name: "新建项目" }).first().click();
    const createDialog = authedPage.getByRole("dialog");
    await createDialog.getByPlaceholder("例如 AnimeStyleV2").fill("e2e-char");
    await createDialog.getByPlaceholder("可选，多词用逗号分隔").fill("e2e_char");
    await createDialog.getByRole("button", { name: "创建项目" }).click();
    await expect(createDialog).toBeHidden({ timeout: 10_000 });

    // 2. Import 2 dataset images via "导入图片" filechooser
    const [chooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "导入图片" }).click(),
    ]);
    await chooser.setFiles([sample1.filePath, sample2.filePath]);
    await expect(main.getByText("2 张")).toBeVisible({ timeout: 10_000 });

    // 3. Tag incremental + verify autoTags & Caption Editor copyOriginal + Watermark scan + Prepare
    await main.getByRole("button", { name: "增量打标" }).click();
    await expect
      .poll(async () => {
        const d = await harness.apiJson<{ items: Array<{ autoTags?: string[] }> }>(
          "/api/lora/projects/e2e-char",
        );
        return d.items.length === 2 && d.items.every((it) => (it.autoTags?.length ?? 0) > 0);
      }, { timeout: 15_000 })
      .toBe(true);

    // Open first item's Caption Editor and verify 原始（无手打） is non-zero
    await main.locator('[role="button"]').filter({ has: authedPage.locator("img") }).first().click();
    const editorDialog = authedPage.getByRole("dialog");
    await expect(editorDialog).toBeVisible({ timeout: 10_000 });
    await editorDialog.getByRole("button", { name: "复制" }).click();
    const copyOriginalItem = authedPage.getByRole("menuitem", { name: /原始（无手打）/ });
    await expect(copyOriginalItem).toBeVisible();
    await expect(copyOriginalItem).not.toBeDisabled();
    await expect(copyOriginalItem).toHaveText(/原始（无手打）\s*[1-9]\d*/);
    await authedPage.keyboard.press("Escape");
    await expect(copyOriginalItem).toBeHidden({ timeout: 5_000 });
    await editorDialog.getByRole("button", { name: "关闭" }).first().click();
    await expect(editorDialog).toBeHidden({ timeout: 10_000 });

    await main.getByRole("button", { name: "检查水印" }).click();
    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
        return jobs.find((j) => j.kind === "loraWatermarkScan")?.status;
      }, { timeout: 15_000 })
      .toBe("succeeded");

    const directDetect = await harness.apiJson<{
      candidates: Array<{ x: number; y: number; w: number; h: number; confidence: number }>;
    }>(`/api/vision/watermarks/${sample1.sha256}/detect`, { jsonBody: { threshold: 0.25 } });
    expect(directDetect.candidates.length).toBeGreaterThan(0);

    await harness.apiJson(`/api/lora/projects/e2e-char/items/${sample1.sha256}`, {
      method: "PUT",
      jsonBody: { maskRects: [{ x: 0.05, y: 0.8, w: 0.25, h: 0.15 }] },
    });

    const prepareBtn = main.getByRole("button", { name: "准备训练集" });
    await prepareBtn.click();
    await expect(prepareBtn).toBeEnabled({ timeout: 10_000 });

    const minTray = authedPage.getByRole("button", { name: "收起终端" });
    if (await minTray.isVisible()) {
      await minTray.click();
    }

    // 4. Audit tab -> full DatasetAuditReport (buckets + folders + metrics)
    await main.getByRole("tab", { name: "审计与质检" }).click();
    const auditBtn = main.getByRole("button", { name: "生成审计" });
    await expect(auditBtn).toBeEnabled({ timeout: 10_000 });
    await auditBtn.click();
    await expect(main.getByText("有效样本")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("768x768", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("暂无分桶")).toBeHidden();
    await expect(main.getByText("暂无分组数据")).toBeHidden();

    // 4.5. Color Calibration tab -> multi-regime CIELAB swatches + per-item manual override
    await main.getByRole("tab", { name: "色彩校准" }).click();
    const calibrateBtn = main.getByRole("button", { name: "提取校准 Profile" });
    await expect(calibrateBtn).toBeEnabled({ timeout: 10_000 });
    await calibrateBtn.click();
    await expect(main.getByText(/有效 1\/2/)).toBeVisible({ timeout: 15_000 });
    await expect(main.locator('[title^="L* "]').first()).toBeVisible();
    const itemRegimeSelect = main.getByRole("combobox").last();
    await itemRegimeSelect.click();
    await authedPage.getByRole("option", { name: "夜晚暗光" }).click();
    await expect(main.getByText("手动改桶 1")).toBeVisible({ timeout: 10_000 });

    // 5. Train tab -> plan (MetricTile) -> readiness -> auto-train -> separated checkpoint <Select> deploy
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

    await main.getByRole("tab", { name: "云端训练" }).click();
    const planBtn = main.getByRole("button", { name: "生成训练配置" });
    await expect(planBtn).toBeEnabled({ timeout: 10_000 });
    await planBtn.click();
    await expect(main.locator(".metric-tile", { hasText: "总步数" })).toBeVisible({ timeout: 10_000 });
    await expect(main.locator(".metric-tile", { hasText: "Google 授权" })).toBeVisible({ timeout: 10_000 });

    // Separated Weight Deployment block with remoteCheckpoints <Select>
    const deployBox = main.locator(".lora-colab-deploy-box");
    await expect(deployBox).toBeVisible({ timeout: 10_000 });
    const ckptTrigger = deployBox.getByRole("combobox", { name: "目标检查点" });
    await expect(ckptTrigger).toBeVisible({ timeout: 10_000 });
    await ckptTrigger.click();
    const targetCkptOpt = authedPage.getByRole("option", { name: "e2e-char-000005.safetensors" });
    await expect(targetCkptOpt).toBeVisible({ timeout: 10_000 });
    await targetCkptOpt.click();
    await deployBox.getByRole("button", { name: "部署权重到 ComfyUI" }).click();
    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<
          Array<{ id: string; kind: string; status: string; result?: { deploy?: { deployed?: string } } }>
        >("/api/jobs?limit=5");
        const found = jobs.find((j) => j.kind === "colabSync");
        return found?.status === "succeeded" ? found.result?.deploy?.deployed : "";
      }, { timeout: 15_000 })
      .toBe("e2e-char-000005.safetensors");

    await main.getByRole("button", { name: "一键云端训练", exact: true }).click();
    await authedPage.getByRole("button", { name: "开始训练" }).click();

    // Wait for train job; approve if policy placed it in awaitingApproval, then wait for completion
    let trainJobId = "";
    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<Array<{ id: string; kind: string; status: string }>>("/api/jobs?limit=5");
        const found = jobs.find((j) => j.kind === "colabAutoTrain" || j.kind === "colabTrain");
        if (!found) return "";
        trainJobId = found.id;
        return found.status;
      }, { timeout: 15_000 })
      .toMatch(/awaitingApproval|queued|running|succeeded/);

    const initialJob = await harness.apiJson<{ id: string; status: string }>(`/api/jobs/${trainJobId}`);
    if (initialJob.status === "awaitingApproval") {
      await harness.apiJson(`/api/jobs/${trainJobId}/approve`, { jsonBody: { approved: true } });
    }

    await expect
      .poll(async () => {
        const j = await harness.apiJson<{ status: string }>(`/api/jobs/${trainJobId}`);
        return j.status;
      }, { timeout: 30_000 })
      .toBe("succeeded");

    const simAfterTrain = await harness.readSimState();
    expect(simAfterTrain.trainPollStep).toBeGreaterThanOrEqual(2);

    // 6. Verify attach stage executes and completes cleanly too
    const attachJob = await harness.apiJson<{ id: string; status: string }>("/api/lora/projects/e2e-char/colab/attach", {
      jsonBody: { session: "comfy-l4" },
    });
    if (attachJob.status === "awaitingApproval") {
      await harness.apiJson(`/api/jobs/${attachJob.id}/approve`, { jsonBody: { approved: true } });
    }
    await expect
      .poll(async () => {
        const j = await harness.apiJson<{ status: string }>(`/api/jobs/${attachJob.id}`);
        return j.status;
      }, { timeout: 20_000 })
      .toBe("succeeded");
  });
});
