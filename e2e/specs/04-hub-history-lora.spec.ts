import { expect, test } from "../src/fixtures.ts";

test.describe("04 Hub Run History & LoRA Samples / Caption Editor", () => {
  test("exercises full Run History controls: search, refresh, selection, gallery zoom/vision, params, share, reopen, and delete", async ({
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

    // Generate Run 1 from Studio
    await authedPage.getByRole("button", { name: "生成图像" }).click();
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ submissionId: string; state: string }>>("/api/runs");
          return runs.length >= 1 ? runs[0]?.state : "";
        },
        { timeout: 15_000 },
      )
      .toMatch(/completed|succeeded/);

    // Add a tag in Studio and generate Run 2 so we have 2 runs with prompt diff
    const toastClose = authedPage.locator('[role="status"]').getByRole("button", { name: "关闭" });
    if (await toastClose.isVisible().catch(() => false)) {
      await toastClose.click();
    }
    const addInput = authedPage.locator('input[placeholder*="添加"]').first();
    if (await addInput.isVisible()) {
      await addInput.fill("starry_sky");
      await addInput.press("Enter");
    }
    await authedPage.getByRole("button", { name: "生成图像" }).click();
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ submissionId: string; state: string }>>("/api/runs");
          return runs.length >= 2 && (runs[0]?.state === "succeeded" || runs[0]?.state === "completed");
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // Navigate to Hub -> Run History
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "运行历史" }).click();
    const main = authedPage.getByRole("main");

    await expect(main.getByText(/默认创作合集/).first()).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText(/comfy-l4/).first()).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("生成参数档案").first()).toBeVisible();
    await expect(main.getByText(/euler_ancestral/).first()).toBeVisible();

    // Refresh button
    await main.getByRole("button", { name: "刷新状态" }).click();
    await expect(main.getByRole("button", { name: "刷新状态" })).toBeEnabled({ timeout: 10_000 });

    // Search match & empty-filter state
    const searchInput = main.getByPlaceholder("搜索标题、工作流、实例或提示词");
    await searchInput.fill("CunnyLite");
    await expect(main.getByRole("button", { name: "在 Studio 中打开" })).toBeVisible();
    await searchInput.fill("no-match-xyz");
    await expect(main.getByRole("button", { name: "在 Studio 中打开" })).toHaveCount(0);
    await searchInput.fill("");

    // Select the second (older) run in the sidebar list, then switch back to newest
    const runCards = main.locator("button").filter({ hasText: /CunnyLite/ });
    await expect(runCards).toHaveCount(2, { timeout: 10_000 });
    await runCards.nth(1).click();
    await runCards.nth(0).click();

    // RunOutputGallery: featured zoom -> ImageViewer -> Escape, secondary output click -> Escape
    const zoomBtn = main.locator("button.run-output-featured__zoom");
    await expect(zoomBtn).toBeVisible({ timeout: 10_000 });
    await zoomBtn.click();
    const viewerDialog = authedPage.locator('[role="dialog"]').last();
    await expect(viewerDialog).toBeVisible({ timeout: 5_000 });
    await authedPage.keyboard.press("Escape");

    const secondaryThumb = main.locator("button.cursor-zoom-in").first();
    if (await secondaryThumb.isVisible()) {
      await secondaryThumb.click();
      await expect(viewerDialog).toBeVisible({ timeout: 5_000 });
      await authedPage.keyboard.press("Escape");
      await expect(viewerDialog).toBeHidden({ timeout: 5_000 });
    }

    // RunParamsCard: Copy Seed & Controls Snapshot disclosure
    const copySeedBtn = main.locator('button[title="复制 Seed"]').first();
    if (await copySeedBtn.isVisible()) {
      await copySeedBtn.click();
    }
    const controlsToggle = main.getByRole("button", { name: /工作流控件快照/ });
    if (await controlsToggle.isVisible()) {
      await controlsToggle.click();
      await expect(main.locator("dl dt").first()).toBeVisible({ timeout: 5_000 });
    }

    // Copy Positive & Negative prompt buttons
    const copyButtons = main.getByRole("button", { name: "复制", exact: true });
    await expect(copyButtons).toHaveCount(2, { timeout: 5_000 });
    await copyButtons.nth(0).click();
    await copyButtons.nth(1).click();

    // Share with Agent dialog opens cleanly from Run History
    await main.getByRole("button", { name: "共享给 Agent" }).click();
    const shareDialog = authedPage.getByRole("dialog");
    await expect(shareDialog.getByText("共享给外部 Agent")).toBeVisible({ timeout: 5_000 });
    await shareDialog.getByRole("button", { name: "关闭" }).first().click();
    await expect(shareDialog).toBeHidden({ timeout: 5_000 });

    // Send output to Vision from RunOutputGallery, then return to Run History
    const sendVisionBtn = main.getByRole("button", { name: "分析图片" }).first();
    await expect(sendVisionBtn).toBeVisible();
    await sendVisionBtn.click();
    await expect(main.getByText(/素材与视觉|视觉分析/).first()).toBeVisible({ timeout: 10_000 });
    await authedPage.getByRole("button", { name: "运行历史" }).click();
    await expect(main.getByRole("button", { name: "在 Studio 中打开" })).toBeVisible({ timeout: 10_000 });

    // Open in Studio
    await main.getByRole("button", { name: "在 Studio 中打开" }).click();
    await expect(authedPage.getByRole("tab", { name: "Studio" })).toHaveAttribute("aria-selected", "true");

    // Return to Run History and delete both archived runs -> empty state
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "运行历史" }).click();
    for (let i = 0; i < 2; i += 1) {
      const openBtn = main.getByRole("button", { name: "在 Studio 中打开" });
      await expect(openBtn).toBeVisible({ timeout: 10_000 });
      await openBtn.locator("..").locator("button").last().click();
      const confirmDialog = authedPage.getByRole("dialog");
      await expect(confirmDialog.getByText("确认删除运行记录？")).toBeVisible();
      await confirmDialog.getByRole("button", { name: "删除" }).click();
      await expect(confirmDialog).toBeHidden({ timeout: 10_000 });
    }
    await expect(main.getByText(/尚无归档运行记录/)).toBeVisible({ timeout: 10_000 });
  });

  test("exercises LoRA project switching, tag filter rules, quick tag editor, gallery batch manage, and caption/watermark editor UI", async ({
    harness,
    authedPage,
  }) => {
    const sampleMultiWm = await harness.createTaggedPngFile("sample_wm.png", {
      width: 768,
      height: 768,
      bands: [
        [232, 190, 170, 255],
        [70, 130, 210, 255],
        [240, 200, 110, 255],
      ],
      watermarkMode: "multi",
      tags: ["sunlight:0.86", "smile:0.78"],
    });
    const sampleClean = await harness.createTaggedPngFile("sample_clean.png", {
      width: 768,
      height: 768,
      rgba: [220, 180, 160, 255],
      watermarkMode: "clean",
      tags: ["indoors:0.84"],
    });
    const sampleExtra = await harness.createMultiColorPngFile("sample_extra.png", {
      width: 768,
      height: 768,
      layout: "quadrants",
    });

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "LoRA 工坊" }).click();
    const main = authedPage.getByRole("main");

    // Verify dead "扫描磁盘" button does NOT exist
    await expect(main.getByRole("button", { name: "扫描磁盘" })).toHaveCount(0);

    // 1. Create Project 1 exercising preset / predictionType / trigger controls
    await main.getByRole("button", { name: "新建项目" }).first().click();
    const createDialog = authedPage.getByRole("dialog");
    await createDialog.getByPlaceholder("例如 AnimeStyleV2").fill("e2e-char");
    const dialogCombos = createDialog.getByRole("combobox");
    await dialogCombos.nth(0).click();
    await authedPage.getByRole("option", { name: "标准 LoRA" }).click();
    await dialogCombos.nth(0).click();
    await authedPage.getByRole("option", { name: /LoCon/ }).click();
    await dialogCombos.nth(1).click();
    await authedPage.getByRole("option", { name: /v-prediction/ }).click();
    await dialogCombos.nth(1).click();
    await authedPage.getByRole("option", { name: /EPS/ }).click();
    await createDialog.getByPlaceholder("可选，多词用逗号分隔").fill("e2e_char");
    await createDialog.getByRole("button", { name: "创建项目" }).click();
    await expect(createDialog).toBeHidden({ timeout: 10_000 });

    // Create Project 2 and switch back to e2e-char via header project switcher <Select>
    await main.getByRole("button", { name: "新建项目" }).first().click();
    const createDialog2 = authedPage.getByRole("dialog");
    await createDialog2.getByPlaceholder("例如 AnimeStyleV2").fill("e2e-secondary");
    await createDialog2.getByRole("button", { name: "创建项目" }).click();
    await expect(createDialog2).toBeHidden({ timeout: 10_000 });

    const projectSwitcher = main.getByRole("combobox").first();
    await projectSwitcher.click();
    await authedPage.getByRole("option", { name: "e2e-char" }).click();
    await expect(projectSwitcher).toContainText("e2e-char", { timeout: 10_000 });
    await expect(main.getByRole("button", { name: "扫描磁盘" })).toHaveCount(0);

    // 2. LoraTagFilterBar: quick blacklist pill, custom blacklist/keep inputs, threshold, cancel & save
    await main.getByRole("button", { name: "编辑过滤规则" }).click();
    await main.getByRole("button", { name: /^\+ censored/ }).click();
    await main.getByRole("button", { name: "全项目排除词" }).click();
    await main.getByLabel("全项目排除词").fill("watermark_text");
    await main.getByLabel("全项目排除词").press("Enter");
    await main.getByRole("button", { name: "强制保留词" }).click();
    await main.getByLabel("强制保留词").fill("blue_hair");
    await main.getByLabel("强制保留词").press("Enter");
    const thresholdInput = main.getByLabel("通用词置信度阈值");
    await thresholdInput.fill("0.22");
    await main.getByRole("button", { name: "取消" }).click();
    await expect(main.getByText("0.35")).toBeVisible();

    await main.getByRole("button", { name: "编辑过滤规则" }).click();
    await main.getByRole("button", { name: /^\+ censored/ }).click();
    await main.getByRole("button", { name: "强制保留词" }).click();
    await main.getByLabel("强制保留词").fill("blue_hair");
    await main.getByLabel("强制保留词").press("Enter");
    await main.getByLabel("通用词置信度阈值").fill("0.24");
    await main.getByRole("button", { name: "保存过滤规则" }).click();
    await expect(main.getByText("0.24")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("censored").first()).toBeVisible();
    await expect(main.getByText("blue hair").first()).toBeVisible();

    // 3. LoraQuickTagEditor: switch groups, edit, add/rename/add-tags/remove-tag/save, then delete/clear/reset
    await main.getByRole("button", { name: /构图景别/ }).click();
    await main.getByRole("button", { name: "编辑快捷词表" }).click();
    await main.getByRole("button", { name: "新增分类" }).click();
    const newGroupInput = main.getByPlaceholder("输入新分类名");
    await newGroupInput.fill("测试分类");
    await newGroupInput.press("Enter");
    await main.getByLabel("分类名").fill("E2E分类");
    await main.getByRole("button", { name: "添加标签，逗号分隔，回车追加" }).click();
    const addTagsInput = main.getByPlaceholder("添加标签，逗号分隔，回车追加");
    await addTagsInput.fill("rim_light, bokeh_test");
    await addTagsInput.press("Enter");
    await main.getByRole("button", { name: "bokeh test", exact: true }).click();
    await main.getByRole("button", { name: "保存词表" }).click();
    await expect(main.getByRole("button", { name: /E2E分类/ })).toBeVisible({ timeout: 10_000 });

    await main.getByRole("button", { name: "编辑快捷词表" }).click();
    await main.getByRole("button", { name: /E2E分类/ }).click();
    await main.getByRole("button", { name: "删除分类" }).click();
    await main.getByRole("button", { name: "清空词表" }).click();
    await expect(main.getByText("当前未保留任何快捷分类")).toBeVisible();
    await main.getByRole("button", { name: "恢复默认模板" }).click();
    await main.getByRole("button", { name: "保存词表" }).click();
    await expect(main.getByRole("button", { name: /视角机位/ })).toBeVisible({ timeout: 10_000 });
    await expect(main.getByRole("button", { name: /E2E分类/ })).toHaveCount(0);

    // 4. Import 3 diverse PNG files into group "portrait", run incremental tag & watermark scan
    await main.getByPlaceholder("默认分组").fill("portrait");
    const [chooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "导入图片" }).click(),
    ]);
    await chooser.setFiles([sampleMultiWm.filePath, sampleClean.filePath, sampleExtra.filePath]);
    await expect(main.getByText("3 张")).toBeVisible({ timeout: 10_000 });

    await main.getByRole("button", { name: "增量打标" }).click();
    await expect
      .poll(
        async () => {
          const d = await harness.apiJson<{ items: Array<{ autoTags?: string[] }> }>("/api/lora/projects/e2e-char");
          return d.items.length === 3 && d.items.every((it) => (it.autoTags?.length ?? 0) > 0);
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    await main.getByRole("button", { name: "检查水印" }).click();
    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "loraWatermarkScan")?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("succeeded");

    const minTray = authedPage.getByRole("button", { name: "收起终端" });
    await expect(minTray).toBeVisible({ timeout: 10_000 });
    await minTray.click();
    await expect(minTray).toBeHidden({ timeout: 5_000 });

    // Filter tabs: verify "水印待检查" isolates watermark candidate items (not clean image)
    const reviewFilterBtn = main.getByRole("button", { name: /水印待检查/ });
    await reviewFilterBtn.click();
    await expect(main.locator('[role="button"]').filter({ has: authedPage.locator("img") }).first()).toBeVisible({
      timeout: 10_000,
    });
    await main.getByRole("button", { name: /全部 3/ }).click();

    // 5. Open Caption Editor on sample_wm.png and exercise EVERY editor & watermark control via REAL UI
    await main
      .locator('[role="button"]')
      .filter({ hasText: sampleMultiWm.sha256.slice(0, 12) })
      .first()
      .click();
    const editor = authedPage.getByRole("dialog");
    await expect(editor).toBeVisible({ timeout: 10_000 });

    // Copy dropdown: 原始（无手打） must be enabled and non-zero
    await editor.getByRole("button", { name: "复制" }).click();
    const copyOrig = authedPage.getByRole("menuitem", { name: /原始（无手打）/ });
    await expect(copyOrig).toBeVisible();
    await expect(copyOrig).toHaveText(/原始（无手打）\s*[1-9]\d*/);
    await authedPage.keyboard.press("Escape");

    // Grouped / Flat toggle
    await editor.getByRole("button", { name: "按词序" }).click();
    await editor.getByRole("button", { name: "按分组" }).click();

    // Add tag via input + autocomplete, quick tag toggle, inline quick tag editor open/cancel, raw textarea edit
    const tagInput = editor.getByPlaceholder("输入新标签，逗号分隔");
    await tagInput.fill("1girl");
    await expect(editor.locator("button").filter({ hasText: "1girl" }).first()).toBeVisible({ timeout: 5_000 });
    await tagInput.fill("e2e_manual_tag");
    await editor.getByRole("button", { name: "添加", exact: true }).click();
    await expect(editor.locator("#lora-caption-textarea")).toHaveValue(/e2e manual tag/);

    // Toggle quick tag pill and open/cancel inline quick tag editor
    await editor.getByRole("button", { name: /^\+ from below/ }).click();
    await expect(editor.locator("#lora-caption-textarea")).toHaveValue(/from below/);
    await editor.getByRole("button", { name: "编辑快捷词表" }).click();
    await editor.getByRole("button", { name: "取消" }).click();

    // Remove one chip and blacklist one chip
    const removeChip = editor.getByRole("button", { name: "e2e manual tag", exact: true });
    await removeChip.click();
    const blacklistBtn = editor.getByRole("button", { name: "blacklist solo" });
    if (await blacklistBtn.isVisible()) {
      await blacklistBtn.click();
    }

    // Raw textarea edit
    const captionArea = editor.locator("#lora-caption-textarea");
    const curVal = await captionArea.inputValue();
    await captionArea.fill(`${curVal}, studio_hand_tag`);
    await expect(editor.getByText("未保存修改")).toBeVisible();

    // WatermarkRegionEditor via REAL UI (detect -> accept -> dismiss -> add coords -> undo -> clear -> add coords)
    await editor.getByRole("button", { name: "自动检查水印" }).click();
    await expect(editor.getByText(/发现 \d+ 处候选区域/)).toBeVisible({ timeout: 10_000 });
    await editor.getByRole("button", { name: /加入 1/ }).click();
    await expect(editor.getByText("已框选 1 处")).toBeVisible();
    await editor.getByRole("button", { name: "忽略建议" }).click();

    await editor.getByRole("button", { name: "按坐标添加区域" }).click();
    await editor.getByRole("button", { name: "添加区域", exact: true }).click();
    await expect(editor.getByText("已框选 2 处")).toBeVisible();
    await editor.getByRole("button", { name: "撤销", exact: true }).click();
    await expect(editor.getByText("已框选 1 处")).toBeVisible();
    await editor.getByRole("button", { name: "清空蒙版" }).click();
    await expect(editor.getByText("已框选 0 处")).toBeVisible();
    await editor.getByRole("button", { name: "按坐标添加区域" }).click();
    await editor.getByRole("button", { name: "添加区域", exact: true }).click();
    await expect(editor.getByText("已框选 1 处")).toBeVisible();

    // Save via Ctrl+S shortcut -> verify persisted mask & caption
    await authedPage.keyboard.press("Control+s");
    await expect(editor.getByText("未保存修改")).toBeHidden({ timeout: 10_000 });
    const afterSave = await harness.apiJson<{ items: Array<{ sha256: string; maskRects: unknown[]; captionOverride?: string }> }>(
      "/api/lora/projects/e2e-char",
    );
    const savedWm = afterSave.items.find((i) => i.sha256 === sampleMultiWm.sha256);
    expect(savedWm?.maskRects.length).toBe(1);
    expect(savedWm?.captionOverride).toContain("studio_hand_tag");

    // Keyboard Alt+ArrowRight -> Prev/Next -> Exclude/Restore -> Revert Auto -> Save & Next
    await authedPage.keyboard.press("Alt+ArrowRight");
    await expect(editor.getByText("第 2 / 3 张")).toBeVisible({ timeout: 5_000 });
    await editor.getByRole("button", { name: "上一张" }).click();
    await expect(editor.getByText("第 1 / 3 张")).toBeVisible({ timeout: 5_000 });

    await editor.getByRole("button", { name: "排除此图" }).click();
    await expect(editor.getByText("已排除")).toBeVisible({ timeout: 5_000 });
    await editor.getByRole("button", { name: "恢复使用" }).click();
    await expect(editor.getByText("已排除")).toBeHidden({ timeout: 5_000 });

    await editor.getByRole("button", { name: "恢复自动清洗" }).click();
    await expect(editor.getByText("自动清洗", { exact: true })).toBeVisible({ timeout: 10_000 });

    await captionArea.fill(`${await captionArea.inputValue()}, keep_for_next`);
    await editor.getByRole("button", { name: "保存并下一张" }).click();
    await expect(editor.getByText("第 2 / 3 张")).toBeVisible({ timeout: 10_000 });
    await editor.getByRole("button", { name: "关闭" }).first().click();
    await expect(editor).toBeHidden({ timeout: 5_000 });

    // Verify masked filter tab shows 1 item
    await main.getByRole("button", { name: /已遮罩 1/ }).click();
    await expect(main.locator('[role="button"]').filter({ has: authedPage.locator("img") })).toHaveCount(1);
    await main.getByRole("button", { name: /全部 3/ }).click();

    // 6. Gallery Batch Manage: Select All, Clear, Batch Add/Remove tags, Remove Selected
    await main.getByRole("button", { name: "批量管理" }).click();
    await main.getByRole("button", { name: "全选当前" }).click();
    await expect(main.getByText("已选 3 张")).toBeVisible();
    await main.getByRole("button", { name: "取消选择" }).click();
    await expect(main.getByText("已选 3 张")).toBeHidden();

    const galleryCards = main.locator('[role="button"]').filter({ has: authedPage.locator("img") });
    await galleryCards.nth(0).click();
    await galleryCards.nth(1).click();
    await expect(main.getByText("已选 2 张")).toBeVisible();
    await main.getByPlaceholder("批量标签，逗号分隔，回车追加").fill("e2e_batch_tag");
    await main.getByRole("button", { name: "批量追加" }).click();
    await expect(main.getByPlaceholder("批量标签，逗号分隔，回车追加")).toHaveValue("", { timeout: 10_000 });
    await main.getByPlaceholder("批量标签，逗号分隔，回车追加").fill("e2e_batch_tag");
    await main.getByRole("button", { name: "批量移除" }).click();
    await expect(main.getByPlaceholder("批量标签，逗号分隔，回车追加")).toHaveValue("", { timeout: 10_000 });

    await main.getByRole("button", { name: "取消选择" }).click();
    await main
      .locator('[role="button"]')
      .filter({ hasText: sampleExtra.sha256.slice(0, 12) })
      .first()
      .click();
    await main.getByRole("button", { name: /移除所选 \(1\)/ }).click();
    const confirmRemove = authedPage.getByRole("dialog");
    await expect(confirmRemove.getByText("确认从项目移除选中样本？")).toBeVisible();
    await expect(confirmRemove.getByText(/01_raw/)).toHaveCount(0);
    await confirmRemove.getByRole("button", { name: "确认移除" }).click();
    await expect(main.getByText("2 张")).toBeVisible({ timeout: 10_000 });
    await main.getByRole("button", { name: "完成", exact: true }).click();

    // Hover exclude/restore on first card, prepare dataset, then use "前往云端训练" shortcut
    const firstCard = main.locator('[role="button"]').filter({ has: authedPage.locator("img") }).first();
    await firstCard.hover();
    await firstCard.locator('button[title="排除此图"]').click();
    await expect(main.getByRole("button", { name: /已排除 1/ })).toBeVisible({ timeout: 10_000 });
    await firstCard.hover();
    await firstCard.locator('button[title="恢复使用"]').click();
    await expect(main.getByRole("button", { name: /已排除 0/ })).toBeVisible({ timeout: 10_000 });

    const beforePrepare = await harness.apiJson<{ paths: Record<string, unknown> }>("/api/lora/projects/e2e-char");
    expect(beforePrepare.paths.datasetDir).toBeUndefined();
    expect("rawDir" in beforePrepare.paths).toBe(false);
    expect("outputDir" in beforePrepare.paths).toBe(false);

    const prepareBtn = main.getByRole("button", { name: "准备训练集" });
    await prepareBtn.click();
    await expect(prepareBtn).toBeEnabled({ timeout: 10_000 });
    await expect
      .poll(
        async () => {
          const afterPrepare = await harness.apiJson<{ paths: { datasetDir?: unknown } }>(
            "/api/lora/projects/e2e-char",
          );
          return typeof afterPrepare.paths.datasetDir === "string" && afterPrepare.paths.datasetDir.length > 0;
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    await main.getByRole("button", { name: "前往云端训练" }).click();
    await expect(main.getByRole("tab", { name: "云端训练" })).toHaveAttribute("aria-selected", "true");
  });
});
