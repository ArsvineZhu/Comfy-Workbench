import { expect, test } from "../src/fixtures.ts";

test.describe("10 LoRA Dataset Audit, Multi-Regime Calibration, Plan/Capacity & Full Colab Training", () => {
  test("exercises Audit duplicates/low-res/tag-stats, CIELAB calibration cluster/override persistence, capacity bar, and Colab deploy/train/attach/fail UI", async ({
    harness,
    authedPage,
  }) => {
    // Seed diverse dataset fixtures: near-duplicate 768x768 pair, night skin regime, no-skin blue image, low-res 256x256
    const dupA = await harness.createTaggedPngFile("dup_a.png", {
      width: 768,
      height: 768,
      bands: [
        [242, 206, 184, 255],
        [250, 232, 198, 255],
        [235, 195, 174, 255],
      ],
      tags: ["sunlight:0.91", "outdoors:0.86"],
      extraText: { e2e_dup: "a" },
    });
    const dupB = await harness.createTaggedPngFile("dup_b.png", {
      width: 768,
      height: 768,
      bands: [
        [242, 206, 184, 255],
        [250, 232, 198, 255],
        [235, 195, 174, 255],
      ],
      tags: ["sunlight:0.91", "outdoors:0.86"],
      extraText: { e2e_dup: "b" },
    });
    const nightSkin = await harness.createTaggedPngFile("night_skin.png", {
      width: 768,
      height: 768,
      bands: [
        [172, 138, 128, 255],
        [30, 36, 62, 255],
        [182, 146, 136, 255],
      ],
      tags: ["night:0.90", "dim_lighting:0.84"],
    });
    const noSkinBlue = await harness.createTaggedPngFile("no_skin_blue.png", {
      width: 768,
      height: 768,
      rgba: [50, 125, 220, 255],
      tags: ["blue_sky:0.88"],
    });
    const lowRes = await harness.createLowResPngFile("lowres_warn.png", {
      width: 256,
      height: 256,
      rgba: [222, 184, 164, 255],
      textChunks: { e2e_tags: "indoors:0.85" },
    });

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "LoRA 工坊" }).click();
    const main = authedPage.getByRole("main");

    // 1. Create project & import files across two groups ("outdoor" and "night")
    await main.getByRole("button", { name: "新建项目" }).first().click();
    const createDialog = authedPage.getByRole("dialog");
    await createDialog.getByPlaceholder("例如 AnimeStyleV2").fill("e2e-calib");
    await createDialog.getByPlaceholder("可选，多词用逗号分隔").fill("e2e_calib");
    await createDialog.getByRole("button", { name: "创建项目" }).click();
    await expect(createDialog).toBeHidden({ timeout: 10_000 });

    await main.getByPlaceholder("默认分组").fill("outdoor");
    const [chooser1] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "导入图片" }).click(),
    ]);
    await chooser1.setFiles([dupA.filePath, dupB.filePath, lowRes.filePath]);
    await expect(main.getByText("3 张")).toBeVisible({ timeout: 10_000 });

    await main.getByPlaceholder("默认分组").fill("night");
    const [chooser2] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "导入图片" }).click(),
    ]);
    await chooser2.setFiles([nightSkin.filePath, noSkinBlue.filePath]);
    await expect(main.getByText("5 张")).toBeVisible({ timeout: 10_000 });

    // Tag & prepare
    await main.getByRole("button", { name: "增量打标" }).click();
    await expect
      .poll(
        async () => {
          const d = await harness.apiJson<{ items: Array<{ autoTags?: string[] }> }>("/api/lora/projects/e2e-calib");
          return d.items.length === 5 && d.items.every((it) => (it.autoTags?.length ?? 0) > 0);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    const prepareBtn = main.getByRole("button", { name: "准备训练集" });
    await prepareBtn.click();
    await expect(prepareBtn).toBeEnabled({ timeout: 10_000 });

    const dismissAutoTagTray = authedPage.getByRole("button", { name: "收起终端" });
    if (await dismissAutoTagTray.isVisible()) {
      await dismissAutoTagTray.click();
      await expect(dismissAutoTagTray).toBeHidden({ timeout: 5_000 });
    }

    // 2. Audit & QA tab: buckets, folders, duplicate cluster exclude/restore, low-res warning & exclude, TagStatsCard
    await main.getByRole("tab", { name: "审计与质检" }).click();
    await main.getByRole("button", { name: "生成审计" }).click();
    await expect(main.getByText("数据集健康审计")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("768x768", { exact: true })).toBeVisible();
    await expect(main.getByText("outdoor").first()).toBeVisible();
    await expect(main.getByText("night").first()).toBeVisible();

    // Duplicate cluster card -> exclude member -> audit updates excluded count and resolves duplicate
    await expect(main.getByText(/簇 #1/)).toBeVisible({ timeout: 10_000 });
    const dupSection = main
      .locator("div")
      .filter({ hasText: /簇 #1/ })
      .filter({ has: authedPage.getByRole("button", { name: "排除此图" }) })
      .last();
    await dupSection.getByRole("button", { name: "排除此图" }).first().click();
    await expect(main.getByText(/原始 5 · 排除 1/)).toBeVisible({ timeout: 10_000 });

    // Low-res review card -> exclude low-res image
    await expect(main.getByText("需人工复核图像")).toBeVisible();
    await expect(main.getByText("256x256")).toBeVisible();
    const lowResRow = main
      .locator("div")
      .filter({ hasText: "256x256" })
      .filter({ has: authedPage.getByRole("button", { name: "排除此图" }) })
      .last();
    await lowResRow.getByRole("button", { name: "排除此图" }).click();
    await expect(main.getByText(/原始 5 · 排除 2/)).toBeVisible({ timeout: 10_000 });

    // Restore excluded items from Samples tab so calibration sees all valid skin regimes + no-skin blue
    await main.getByRole("tab", { name: "样本与标注" }).click();
    await main.getByRole("button", { name: /已排除 2/ }).click();
    for (let i = 0; i < 2; i += 1) {
      const card = main.locator('[role="button"]').filter({ has: authedPage.locator("img") }).first();
      await card.hover();
      await card.locator('button[title="恢复使用"]').click();
    }
    await expect(main.getByRole("button", { name: /已排除 0/ })).toBeVisible({ timeout: 10_000 });
    await main.getByRole("tab", { name: "审计与质检" }).click();
    await main.getByRole("button", { name: "生成审计" }).click();
    await expect(main.getByText(/原始 5 · 排除 0/)).toBeVisible({ timeout: 10_000 });

    // LoraAuditTagStatsCard: search, folder select, grouped/freq toggle, group pills
    const tagSearch = main.getByPlaceholder("搜索词条或中文…");
    await tagSearch.fill("sunlight");
    await expect(main.getByText("sunlight").first()).toBeVisible();
    await tagSearch.fill("no-such-tag-zzz");
    await expect(main.getByText("未匹配到词条")).toBeVisible();
    await tagSearch.fill("");

    const folderSelect = main.getByRole("combobox").filter({ hasText: /全部目录|outdoor|night/ }).first();
    await folderSelect.click();
    await authedPage.getByRole("option", { name: "night" }).click();
    await folderSelect.click();
    await authedPage.getByRole("option", { name: "全部目录" }).click();

    await main.getByRole("button", { name: "按频次" }).click();
    await main.getByRole("button", { name: "按分组" }).click();
    const allGroupsPill = main.getByRole("button", { name: /^全部 \(\d+\)/ });
    await expect(allGroupsPill).toBeVisible();
    await allGroupsPill.locator("..").locator("button").nth(1).click();
    await allGroupsPill.click();

    // 3. Color Calibration tab: semantic vs cluster (2/3/4), regime card click, filter pills, override persistence, reset
    await main.getByRole("tab", { name: "色彩校准" }).click();
    await main.getByRole("button", { name: "提取校准 Profile" }).click();
    await expect(main.locator('[title^="L* "]').first()).toBeVisible({ timeout: 15_000 });
    await expect(main.getByRole("button", { name: /低肤色跳过/ })).toBeVisible();

    // Switch to cluster strategy, choose 2 clusters, extract, then return to semantic
    await main.getByRole("button", { name: "无监督光度聚类" }).click();
    const clusterSelect = main.getByRole("combobox").nth(1);
    await clusterSelect.click();
    await authedPage.getByRole("option", { name: "2 簇" }).click();
    await main.getByRole("button", { name: "提取校准 Profile" }).click();
    await expect(main.locator('[title^="L* "]').first()).toBeVisible({ timeout: 15_000 });

    await main.getByRole("button", { name: "语义光影分桶" }).click();
    await main.getByRole("button", { name: "提取校准 Profile" }).click();
    await expect(main.locator('[title^="L* "]').first()).toBeVisible({ timeout: 15_000 });

    // Regime card click & filter pills
    const regimeCard = main.locator('[title^="L* "]').first().locator("xpath=ancestor::div[contains(@class,'cursor-pointer')]").first();
    await regimeCard.click();
    await main.getByRole("button", { name: /低肤色跳过/ }).click();
    await expect(main.getByText("皮肤占比过低，已跳过").first()).toBeVisible();
    await main.getByRole("button", { name: /^全部 \(\d+\)/ }).click();

    // Per-item override to "夜晚暗光" -> reload persistence -> reset overrides
    const itemRegimeSelect = main.getByRole("combobox").last();
    await itemRegimeSelect.click();
    await authedPage.getByRole("option", { name: "夜晚暗光" }).click();
    await expect(main.getByText("手动改桶 1")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByRole("button", { name: /已手动改 \(1\)/ })).toBeVisible();

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "LoRA 工坊" }).click();
    await main.getByRole("tab", { name: "色彩校准" }).click();
    await expect(main.getByText("手动改桶 1")).toBeVisible({ timeout: 10_000 });

    await main.getByRole("button", { name: "清空手动改桶" }).click();
    await expect(main.getByText("手动改桶 1")).toBeHidden({ timeout: 10_000 });

    // 4. Cloud Training tab: Toolbar, CapacityBar, Readiness, Deploy, Auto-Train, Attach, and Failure Surface
    await harness.updateSimState({
      authenticated: true,
      driveMounted: true,
      baseModelReady: true,
      trainRunning: false,
      trainPollStep: 0,
      trainStopped: false,
      trainFailExitCode: null,
      remoteCheckpoints: {
        "e2e-calib": ["e2e-calib-000010.safetensors", "e2e-calib-000005.safetensors"],
      },
      deployedLoras: [],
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

    // Share with Agent dialog from LoraProjectToolbar
    await main.getByRole("button", { name: "共享给 Agent" }).click();
    const shareDlg = authedPage.getByRole("dialog");
    await expect(shareDlg.getByText("共享给外部 Agent")).toBeVisible({ timeout: 5_000 });
    await shareDlg.getByRole("button", { name: "关闭" }).first().click();

    // LoraCapacityBar (Scheme A inside LoraProjectToolbar): expand, edit Dim/Alpha/Conv/LR, save, collapse & reset
    const capacityToggle = main.getByRole("button", { name: /网络容量与学习率/ });
    await capacityToggle.click();
    await expect(capacityToggle).toHaveAttribute("data-state", "open");
    await main.locator("#lora-cap-dim").fill("64");
    await main.locator("#lora-cap-alpha").fill("32");
    await main.locator("#lora-cap-conv-dim").fill("32");
    await main.locator("#lora-cap-conv-alpha").fill("16");
    await main.getByRole("button", { name: "1e-4", exact: true }).click();
    await expect(main.locator("#lora-cap-lr")).toHaveValue("0.0001");
    await main.locator("#lora-cap-lr").fill("0.00015");
    await main.getByRole("button", { name: "保存容量配置" }).click();
    const resetCapacityBtn = main.getByRole("button", { name: "恢复预设默认" });
    await expect(resetCapacityBtn).toBeEnabled({ timeout: 10_000 });
    await expect(main.getByText("自定义", { exact: true })).toHaveCount(0);
    await capacityToggle.click();
    await expect(capacityToggle).toHaveAttribute("data-state", "closed");
    await expect(main.getByText("64 / 32")).toBeVisible();
    await capacityToggle.click();
    await expect(capacityToggle).toHaveAttribute("data-state", "open");
    await resetCapacityBtn.click();
    await expect(resetCapacityBtn).toBeDisabled({ timeout: 10_000 });
    await capacityToggle.click();
    await expect(capacityToggle).toHaveAttribute("data-state", "closed");
    await expect(main.getByText("32 / 16")).toBeVisible();

    // Generate Plan
    await main.locator("#lora-target-steps").fill("1200");
    await main.getByRole("button", { name: "生成训练配置" }).click();
    await expect(main.locator(".lora-colab-summary")).toContainText("1200", { timeout: 10_000 });

    // Verify real LoraReadinessBar checks (Auth, Drive, Base Model, GPU)
    await expect(main.locator(".lora-readiness__item", { hasText: "Google 授权" })).toContainText("已授权", {
      timeout: 10_000,
    });
    await expect(main.locator(".lora-readiness__item", { hasText: "Google Drive" })).toContainText("已挂载");
    await expect(main.locator(".lora-readiness__item", { hasText: "底模缓存" })).toContainText("已缓存");
    await expect(main.locator(".lora-readiness__item", { hasText: "云端 GPU" })).toContainText("NVIDIA L4");

    // Step-by-step disclosure: Push Dataset -> verify uploadCount increments
    await main.getByRole("button", { name: "分步训练控制" }).click();
    await main.getByRole("button", { name: "1. 推送数据集" }).click();
    await expect
      .poll(async () => (await harness.readSimState()).uploadCount, { timeout: 15_000 })
      .toBeGreaterThanOrEqual(1);
    const closeTray = authedPage.getByRole("button", { name: "收起终端" });
    if (await closeTray.isVisible()) await closeTray.click();

    // Deploy specific checkpoint from <Select> and verify deployedLoras in sim_state
    const deployBox = main.locator(".lora-colab-deploy-box");
    const ckptTrigger = deployBox.getByRole("combobox", { name: "目标检查点" });
    await ckptTrigger.click();
    await authedPage.getByRole("option", { name: "e2e-calib-000005.safetensors" }).click();
    await deployBox.getByRole("button", { name: "部署权重到 ComfyUI" }).click();
    await expect
      .poll(async () => (await harness.readSimState()).deployedLoras, { timeout: 15_000 })
      .toContain("e2e-calib-000005.safetensors");
    if (await closeTray.isVisible()) await closeTray.click();

    // Toggle Resume switch ON and launch One-Click Auto-Train (approve via TerminalTray UI if awaitingApproval)
    const resumeSwitch = main.getByRole("switch");
    await resumeSwitch.click();
    await expect(resumeSwitch).toHaveAttribute("aria-checked", "true");
    await main.getByRole("button", { name: "一键云端训练", exact: true }).click();
    await authedPage.getByRole("button", { name: "开始训练" }).click();

    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await expect(tray).toBeVisible({ timeout: 10_000 });
    const approveBtn = tray.getByRole("button", { name: "批准执行" });
    if (await approveBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await approveBtn.click();
    }
    await expect(tray.getByText("已完成").first()).toBeVisible({ timeout: 30_000 });
    expect((await harness.readSimState()).trainPollStep).toBeGreaterThanOrEqual(2);
    if (await closeTray.isVisible()) await closeTray.click();

    // Remote running training -> Refresh Readiness -> click REAL UI "接管远端日志" button
    await harness.updateSimState({ trainRunning: true, trainPollStep: 0, trainResumed: true, trainStopped: false });
    await main.getByRole("button", { name: "刷新状态" }).first().click();
    const attachBtn = main.getByRole("button", { name: "接管远端日志" });
    await expect(attachBtn).toBeVisible({ timeout: 10_000 });
    await attachBtn.click();
    await expect(tray).toBeVisible({ timeout: 10_000 });
    if (await approveBtn.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await approveBtn.click();
    }
    await expect(tray.getByText("已完成").first()).toBeVisible({ timeout: 25_000 });
    if (await closeTray.isVisible()) await closeTray.click();

    // Training failure surface via trainFailExitCode -> Step 3 Train Only -> failed status & error banner in TerminalTray
    await harness.updateSimState({ trainFailExitCode: 2, trainPollStep: 0, trainRunning: false, trainResumed: false });
    await main.getByRole("button", { name: "刷新状态" }).first().click();
    await main.getByRole("button", { name: "3. 仅启动训练" }).click();
    await authedPage.getByRole("button", { name: "启动训练" }).click();
    await expect(tray).toBeVisible({ timeout: 10_000 });
    await expect(tray.getByText("失败").first()).toBeVisible({ timeout: 25_000 });
  });
});
