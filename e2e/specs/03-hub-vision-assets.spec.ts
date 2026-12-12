import { expect, test } from "../src/fixtures.ts";

test.describe("03 Hub Vision Full Controls, Watermarks, Multi-Color CV, NSFW Invariants & Crash/Cloud Fallback", () => {
  test("exercises VisionInspector sliders/toggles, multi-color CV, Watermarks UI, ResultsPanel, ZoomDialog, GalleryPicker & AddToLora", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 400|status of 422|Failed to load resource/i);

    // Seed a LoRA project as prerequisite for VisionAddToLoraDialog UI
    await harness.apiJson("/api/lora/projects", {
      jsonBody: {
        name: "vision-target-lora",
        baseModel: "waiIllustriousSDXL_v170.safetensors",
        triggerWord: "vtrig",
        preset: "lora",
      },
    });
    await harness.updateSimState({ cvStrictColors: true });

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    const main = authedPage.getByRole("main");
    await expect(authedPage.getByRole("button", { name: "素材与视觉" })).toBeVisible();

    // Multi-color PNG with 3 vivid bands + multi watermark candidates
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

    // Upload via VisionView "选择图片"
    const [chooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await chooser.setFiles(multiImg.filePath);
    await expect(main.getByRole("button", { name: "分析图像" })).toBeVisible({ timeout: 10_000 });

    // Verify SHA-256 deduplication on re-import
    const dupResp = await harness.api("/api/assets/import", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(multiImg.bytes),
    });
    expect(dupResp.status).toBe(200);
    expect(((await dupResp.json()) as { sha256: string }).sha256).toBe(multiImg.sha256);

    // Force local inference, run full analyze (PixAI + U2Net + Oklab + multi-color CV + Watermarks)
    const computeSelect = main.getByRole("combobox").last();
    await computeSelect.click();
    await authedPage.getByRole("option", { name: "强制本机推理" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();

    await expect(main.getByText("1girl")).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText("looking_at_viewer")).toBeVisible();
    await expect(main.getByText(/主体占比/)).toBeVisible();

    // Real pixel multi-color CV extraction (#dc2828, #28be3c, #2850e6)
    await expect(main.getByRole("button", { name: "#dc2828", exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(main.getByRole("button", { name: "#28be3c", exact: true })).toBeVisible();
    await expect(main.getByRole("button", { name: "#2850e6", exact: true })).toBeVisible();

    // VisionInspector: Tag threshold slider filters out lower-confidence tags (looking_at_viewer=0.61, school_uniform=0.72)
    const tagThresholdSlider = main.getByRole("slider", { name: "标签显示阈值" });
    await tagThresholdSlider.focus();
    for (let i = 0; i < 25; i += 1) {
      await authedPage.keyboard.press("ArrowRight");
    }
    await expect(main.getByText("looking_at_viewer")).toHaveCount(0);
    await expect(main.getByText("school_uniform")).toHaveCount(0);
    await expect(main.getByText("1girl")).toBeVisible();
    // Restore tag threshold back down
    for (let i = 0; i < 25; i += 1) {
      await authedPage.keyboard.press("ArrowLeft");
    }
    await expect(main.getByText("looking_at_viewer")).toBeVisible();

    // Color count slider, Subject threshold slider, Re-palette only, U2Net switch toggle
    const colorCountSlider = main.getByRole("slider", { name: "色彩数量" });
    await colorCountSlider.focus();
    await authedPage.keyboard.press("ArrowRight");
    const subjectThresholdSlider = main.getByRole("slider", { name: "主体阈值" });
    await subjectThresholdSlider.focus();
    await authedPage.keyboard.press("ArrowRight");

    await main.getByRole("button", { name: "按当前阈值仅更新色板" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: /色板/ })).toBeVisible({ timeout: 10_000 });

    const u2netSwitch = main.getByRole("switch", { name: "U2Net 主体分割" });
    await u2netSwitch.click();
    await expect(subjectThresholdSlider).toBeHidden();
    await u2netSwitch.click();
    await expect(subjectThresholdSlider).toBeVisible();

    // VisionWatermarkPanel & WatermarkRegionControls via REAL Vision UI
    await expect(main.getByText("发现 3 处候选区域")).toBeVisible({ timeout: 10_000 });
    // Raise confidence slider -> filters 0.41 and 0.68 candidates out
    const wmConfSlider = main.getByRole("slider", { name: "候选置信度" });
    await wmConfSlider.focus();
    for (let i = 0; i < 10; i += 1) {
      await authedPage.keyboard.press("ArrowRight");
    }
    await expect(main.getByText("发现 1 处候选区域")).toBeVisible();
    for (let i = 0; i < 10; i += 1) {
      await authedPage.keyboard.press("ArrowLeft");
    }
    await expect(main.getByText("发现 3 处候选区域")).toBeVisible();

    // Accept all -> Undo -> Clear -> Add by coordinates -> Save -> Discard flow
    await main.getByRole("button", { name: "全部加入" }).click();
    await expect(main.getByText("已框选 3 处")).toBeVisible();
    await main.getByRole("button", { name: "撤销" }).click();
    await expect(main.getByText("已框选 2 处")).toBeVisible();
    await main.getByRole("button", { name: "清空蒙版" }).click();
    await expect(main.getByText("已框选 0 处")).toBeVisible();

    await main.getByRole("button", { name: "按坐标添加区域" }).click();
    await main.getByRole("button", { name: "添加区域", exact: true }).click();
    await expect(main.getByText("已框选 1 处")).toBeVisible();
    await main.getByRole("button", { name: "保存区域" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已保存水印区域" })).toBeVisible({ timeout: 10_000 });

    // Edit again and discard, then dismiss candidates and toggle watermark switch
    await main.getByRole("button", { name: "清空蒙版" }).click();
    await main.getByRole("button", { name: "放弃修改" }).click();
    await expect(main.getByText("已框选 1 处")).toBeVisible();

    const dismissBtn = main.getByRole("button", { name: "忽略建议" });
    if (await dismissBtn.isVisible()) {
      await dismissBtn.click();
    }
    const wmSwitch = main.getByRole("switch", { name: "分析水印" });
    await wmSwitch.click();
    await expect(wmSwitch).toHaveAttribute("aria-checked", "false");
    await wmSwitch.click();
    await expect(wmSwitch).toHaveAttribute("aria-checked", "true");

    // VisionZoomDialog: open zoom preview, switch mode tabs, zoom in, close
    await main.getByRole("button", { name: "放大预览" }).click();
    const zoomDialog = authedPage.getByRole("dialog");
    await expect(zoomDialog).toBeVisible();
    await zoomDialog.getByRole("button", { name: "主体抠图" }).click();
    await zoomDialog.getByRole("button", { name: "蒙版叠加" }).click();
    await zoomDialog.getByRole("button", { name: "原图" }).click();
    await zoomDialog.getByRole("button", { name: "放大" }).click();
    await expect(zoomDialog.getByRole("button", { name: "适合屏幕" })).toContainText("150%");
    await authedPage.keyboard.press("Escape");
    await expect(zoomDialog).toBeHidden();

    // VisionResultsPanel: copy swatch & avg color, filter search, Hide Meta, NSFW toggle, category pills, omit/restore, Copy All
    await main.getByRole("button", { name: /#dc2828/ }).first().click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制色值" })).toBeVisible();

    const tagFilter = main.getByPlaceholder("筛选标签");
    await tagFilter.fill("blue_hair");
    await expect(main.getByText("blue_hair")).toBeVisible();
    await expect(main.getByText("school_uniform")).toHaveCount(0);
    await tagFilter.fill("");

    await main.getByRole("button", { name: "隐藏元信息" }).click();
    await main.getByRole("button", { name: "隐藏元信息" }).click();
    await main.getByRole("button", { name: "NSFW", exact: true }).click();
    await main.getByRole("button", { name: "角色", exact: true }).click();
    await expect(main.getByText("test_char")).toBeVisible();
    await main.getByRole("button", { name: "全部", exact: true }).click();

    // Manual NSFW override toggle in VisionInspector
    const markNsfwBtn = main.getByRole("button", { name: "标记为 NSFW" });
    await expect(markNsfwBtn).toBeVisible();
    await markNsfwBtn.click();
    const markSafeBtn = main.getByRole("button", { name: "标记为安全" });
    await expect(markSafeBtn).toBeVisible({ timeout: 10_000 });
    await markSafeBtn.click();
    await expect(markNsfwBtn).toBeVisible({ timeout: 10_000 });

    // Click tag to copy, omit tag X, restore omitted, Copy All
    await main.getByRole("button", { name: /1girl/ }).first().click();
    await main.locator('button[aria-label="1girl"]').click();
    const restoreBtn = main.getByRole("button", { name: /恢复 \(1\)/ });
    await expect(restoreBtn).toBeVisible();
    await restoreBtn.click();
    await expect(restoreBtn).toHaveCount(0);

    await main.getByRole("button", { name: "复制全部" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制" })).toBeVisible();

    // VisionAddToLoraDialog: add asset to LoRA project via UI
    await main.getByRole("button", { name: "加入 LoRA" }).click();
    const loraDialog = authedPage.getByRole("dialog");
    await expect(loraDialog).toBeVisible();
    await loraDialog.getByPlaceholder("default").fill("vision-picked");
    await loraDialog.getByRole("button", { name: "确认添加" }).click();
    await expect(loraDialog).toBeHidden();
    await expect(authedPage.getByRole("status").filter({ hasText: "已加入 LoRA 项目 vision-target-lora" })).toBeVisible();

    // VisionGalleryPicker: open, switch scopes, search, pick saved asset
    await main.getByRole("button", { name: "从图库选择" }).click();
    const galleryDialog = authedPage.getByRole("dialog");
    await expect(galleryDialog).toBeVisible();
    await galleryDialog.getByRole("tab", { name: "参考输入" }).or(galleryDialog.getByRole("button", { name: "参考输入" })).click();
    await galleryDialog.getByRole("tab", { name: "已保存素材" }).or(galleryDialog.getByRole("button", { name: "已保存素材" })).click();
    const savedTile = galleryDialog.locator("button:has(img)").first();
    await expect(savedTile).toBeVisible({ timeout: 10_000 });
    await savedTile.click();
    await expect(galleryDialog).toBeHidden();

    // Send to Studio navigates back to Studio with imported scene tags
    await main.getByRole("button", { name: "发送到 Studio" }).click();
    await expect(authedPage.getByRole("tab", { name: "Studio" })).toHaveAttribute("aria-selected", "true", { timeout: 10_000 });

    // Return to Hub Vision, upload corrupt file -> error toast, then remove workspace asset
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    const corrupt = await harness.createCorruptFile("broken_vision.png");
    const [corruptChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await corruptChooser.setFiles(corrupt.filePath);
    await expect(authedPage.getByRole("alert")).toBeVisible({ timeout: 10_000 });

    await main.getByRole("button", { name: "移出工作台" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已移出分析工作台" })).toBeVisible({ timeout: 10_000 });
  });

  test("enforces NSFW pixai immutability, worker crash injection on subject_mask/detect_watermarks, and cloud analyze + partial failure fallback", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 500|Failed to load resource/i);
    errorAllowlist.allowHttpStatus5xx.push(/\/api\/vision\//);

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    const main = authedPage.getByRole("main");

    const nsfwImg = await harness.createTaggedPngFile("vision_nsfw_strict.png", {
      rgba: [230, 60, 100, 255],
      nsfw: true,
    });
    const cloudImg = await harness.createTaggedPngFile("vision_cloud_asset.png", {
      rgba: [100, 200, 150, 255],
      watermarkMode: "clean",
    });

    // Upload NSFW asset via UI
    const [nsfwChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await nsfwChooser.setFiles(nsfwImg.filePath);
    await expect(main.getByAltText(nsfwImg.sha256)).toBeVisible({ timeout: 10_000 });

    // Run deduped NSFW scan job (4 items with 1 unique sha -> progress.total = 1)
    const scanJob = await harness.apiJson<{ id: string }>("/api/vision/nsfw-scan", {
      jsonBody: { sha256s: [nsfwImg.sha256, nsfwImg.sha256] },
    });
    await expect
      .poll(async () => (await harness.apiJson<{ status: string }>(`/api/jobs/${scanJob.id}`)).status, { timeout: 15_000 })
      .toBe("succeeded");

    // Verify fast_visual /api/vision/nsfw/check NEVER overwrites authoritative pixai isNsfw=true verdict
    const checkResp = await harness.apiJson<{
      results: Record<string, { isNsfw: boolean; level: string; source: string } | null>;
    }>("/api/vision/nsfw/check", {
      jsonBody: { shas: [nsfwImg.sha256] },
    });
    expect(checkResp.results[nsfwImg.sha256]?.isNsfw).toBe(true);
    expect(checkResp.results[nsfwImg.sha256]?.source).toBe("pixai");

    // SafeImage blurs NSFW until header toggle reveals it
    await expect(authedPage.getByText("此图片可能包含敏感内容").first()).toBeVisible({ timeout: 10_000 });
    await authedPage.getByRole("button", { name: "显示 NSFW 内容" }).click();
    await expect(authedPage.getByText("此图片可能包含敏感内容")).toHaveCount(0);

    // Upload second asset for crash injection + cloud fallback tests
    const [cloudChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await cloudChooser.setFiles(cloudImg.filePath);
    await expect(main.getByAltText(cloudImg.sha256)).toBeVisible({ timeout: 10_000 });

    // Inject one-shot crash on subject_mask and detect_watermarks -> UI surfaces error and recovers cleanly
    await harness.updateSimState({
      injectCrashMethod: "subject_mask",
      crashVisionStderr: "simulated u2net mask crash",
    });
    const computeSelect = main.getByRole("combobox").last();
    await computeSelect.click();
    await authedPage.getByRole("option", { name: "强制本机推理" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();
    await expect(authedPage.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await expect(main.getByRole("button", { name: /图像分析失败/ })).toBeVisible();

    await harness.updateSimState({
      injectCrashMethod: "detect_watermarks",
      crashVisionStderr: "simulated yolo watermark crash",
    });
    await main.getByRole("button", { name: "分析图像" }).click();
    await expect(authedPage.getByRole("alert")).toContainText(/水印检查失败|yolo|crash|失败/i, { timeout: 15_000 });

    // Enable Colab session + test cloud analyze via UI ("自动优先云端") with visionBatchPartialFail fallback
    await harness.updateSimState({
      injectCrashMethod: null,
      crashVisionAlways: false,
      authenticated: true,
      visionBatchPartialFail: [cloudImg.sha256],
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

    await computeSelect.click();
    await authedPage.getByRole("option", { name: "自动优先云端" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: /已更新/ })).toBeVisible({ timeout: 15_000 });

    // Clear partial fail and confirm true cloud analyze via UI ("强制云端 Colab")
    await harness.updateSimState({ visionBatchPartialFail: [] });
    await computeSelect.click();
    await authedPage.getByRole("option", { name: "强制云端 Colab" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: /云端|已更新/ })).toBeVisible({ timeout: 15_000 });
  });
});
