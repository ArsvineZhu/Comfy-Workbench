import { expect, test } from "../src/fixtures.ts";
import type { WorkbenchE2EHarness } from "../src/harness.ts";

async function connectColabViaEnvPopover(
  harness: WorkbenchE2EHarness,
  page: import("@playwright/test").Page,
): Promise<void> {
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

  const envTrigger = page.getByRole("button", { name: "环境与模型" });
  await envTrigger.click();
  const envPopover = page.getByRole("dialog", { name: "环境与模型" }).or(page.locator('[role="dialog"]').first());
  await envPopover.getByRole("button", { name: "刷新状态" }).click();
  const colabBtn = envPopover.getByRole("button", { name: /Colab \(comfy-l4\)/ });
  await expect(colabBtn).toBeVisible({ timeout: 15_000 });
  await colabBtn.click();
  await expect(envTrigger).toContainText("comfy-l4", { timeout: 10_000 });
  await page.keyboard.press("Escape");
}

test.describe("08 Studio Gallery, Model Library, WorkflowInspector, Run Record & ImageViewer", () => {
  test("exercises WorkflowInspector live /object_info schema, PreviewStage Run Record, ImageViewer, and Ref Dock picker", async ({
    harness,
    authedPage,
  }) => {
    harness.mockComfy.registerLora("e2e-live-schema-lora.safetensors");
    await connectColabViaEnvPopover(harness, authedPage);

    // Ensure collection uses CunnyLite-EX-V1
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    const wfCombo = colDialog.getByRole("combobox").nth(1);
    await wfCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();
    await colDialog.getByRole("button", { name: "关闭" }).click();

    // Open WorkflowInspector from PreviewStage toolbar
    const inspectorToggle = authedPage.getByRole("button", { name: "工作流检查器" });
    await inspectorToggle.click();
    await expect(inspectorToggle).toHaveAttribute("aria-pressed", "true");
    await expect(authedPage.getByText("高级参数")).toBeVisible();

    // Verify live /object_info options populated in Checkpoint & LoRA selects from GET /api/workflows/{name}/schema?instance=
    const inspectorPane = authedPage.locator("aside").filter({ hasText: "工作流检查器" }).last();
    const modelsDisclosure = inspectorPane.getByRole("button", { name: "模型与 LoRA" });
    await expect(modelsDisclosure).toBeVisible();

    // Find a combo control under Models and verify sim-ckpt-extra.safetensors or e2e-live-schema-lora.safetensors appears
    const modelCombos = inspectorPane.getByRole("combobox");
    const comboCount = await modelCombos.count();
    expect(comboCount).toBeGreaterThan(0);

    let foundLiveCheckpoint = false;
    let foundLiveLora = false;
    for (let i = 0; i < comboCount; i += 1) {
      await modelCombos.nth(i).click();
      const opts = await authedPage.getByRole("option").allTextContents();
      if (opts.some((o) => o.includes("sim-ckpt-extra.safetensors"))) {
        foundLiveCheckpoint = true;
        await authedPage.getByRole("option", { name: "sim-ckpt-extra.safetensors" }).click();
        continue;
      }
      if (opts.some((o) => o.includes("e2e-live-schema-lora.safetensors"))) {
        foundLiveLora = true;
        await authedPage.getByRole("option", { name: "e2e-live-schema-lora.safetensors" }).click();
        continue;
      }
      await authedPage.keyboard.press("Escape");
    }
    expect(foundLiveCheckpoint).toBe(true);
    expect(foundLiveLora).toBe(true);

    // Toggle Random Seed switch & Advanced switch
    const randomSeedSwitch = inspectorPane.locator("label").filter({ hasText: "每次运行随机种子" }).getByRole("switch");
    const initialRandom = await randomSeedSwitch.getAttribute("aria-checked");
    await randomSeedSwitch.click();
    await expect(randomSeedSwitch).toHaveAttribute("aria-checked", initialRandom === "true" ? "false" : "true");

    const advancedSwitch = inspectorPane.locator("label").filter({ hasText: "高级参数" }).getByRole("switch");
    const inputsBeforeAdv = await inspectorPane.locator('input[type="number"]').count();
    await advancedSwitch.click();
    await expect.poll(() => inspectorPane.locator('input[type="number"]').count()).toBeGreaterThanOrEqual(inputsBeforeAdv);

    // Edit a numeric sampling control (e.g. Steps or CFG), verify scene provenance, promote to collection, then reset
    const numberInputs = inspectorPane.locator('input[type="number"]');
    await expect(numberInputs.first()).toBeVisible();
    await numberInputs.first().fill("32");

    const promoteBtn = inspectorPane.locator('button[aria-label^="将 "][aria-label$=" 设为合集共享"]').first();
    if (await promoteBtn.isVisible()) {
      await promoteBtn.click();
      await expect(authedPage.getByRole("status").filter({ hasText: "已设为合集共享参数" })).toBeVisible();
    }
    const resetBtn = inspectorPane.locator('button[aria-label^="重置 "]').first();
    if (await resetBtn.isVisible()) {
      await resetBtn.click();
    }

    // Toggle a boolean control in Inspector if present (e.g. under References or Postprocess)
    const refDisclosure = inspectorPane.getByRole("button", { name: "参考与姿态控制" });
    if (await refDisclosure.isVisible()) {
      await refDisclosure.click();
    }
    const inspectorSwitches = inspectorPane.getByRole("switch");
    if ((await inspectorSwitches.count()) > 2) {
      const boolSwitch = inspectorSwitches.nth(2);
      const prev = await boolSwitch.getAttribute("aria-checked");
      await boolSwitch.click();
      await expect(boolSwitch).toHaveAttribute("aria-checked", prev === "true" ? "false" : "true");
    }

    // Apply Sampling Defaults to collection
    await inspectorPane.getByRole("button", { name: "将当前采样与画幅设为合集默认" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已将当前采样与画幅参数设为合集默认" })).toBeVisible();

    // Close inspector so PreviewStage has full room
    await inspectorToggle.click();
    await expect(inspectorToggle).toHaveAttribute("aria-pressed", "false");

    // Run a normal generation so PreviewStage shows completed image & Run Record row
    harness.mockComfy.mode = "normal";
    await authedPage.getByRole("button", { name: "生成图像" }).click();
    await expect(authedPage.getByRole("img", { name: "最终成品" }).first()).toBeVisible({ timeout: 15_000 });

    // Open full-screen ImageViewer -> Zoom In -> Zoom Out -> Fit -> Escape
    await authedPage.getByRole("button", { name: "全屏查看" }).click();
    const viewerDialog = authedPage.getByRole("dialog");
    await expect(viewerDialog).toBeVisible();
    const zoomInBtn = viewerDialog.getByRole("button", { name: "放大" });
    await expect(zoomInBtn).toBeEnabled({ timeout: 5_000 });
    await zoomInBtn.click();
    await expect(viewerDialog.getByRole("button", { name: "适合屏幕" })).toContainText("150%");
    await viewerDialog.getByRole("button", { name: "缩小" }).click();
    await expect(viewerDialog.getByRole("button", { name: "适合屏幕" })).toContainText("100%");
    await zoomInBtn.click();
    await viewerDialog.getByRole("button", { name: "适合屏幕" }).click();
    await expect(viewerDialog.getByRole("button", { name: "适合屏幕" })).toContainText("100%");
    await authedPage.keyboard.press("Escape");
    await expect(viewerDialog).toBeHidden();

    // Open Run Record dialog (RunParamsCard): copy seed, pin seed, Controls Snapshot disclosure, restore run
    await authedPage.getByRole("button", { name: "生成记录" }).click();
    const recordDialog = authedPage.getByRole("dialog");
    await expect(recordDialog).toBeVisible();
    const copySeedBtn = recordDialog.locator('button[title="复制 Seed"]');
    if (await copySeedBtn.isVisible()) {
      await copySeedBtn.click();
    }
    const pinSeedBtn = recordDialog.locator('button[title="固定此 Seed 用于复现"]');
    if (await pinSeedBtn.isVisible()) {
      await pinSeedBtn.click();
      await expect(authedPage.getByRole("status").filter({ hasText: "已固定 Seed" })).toBeVisible();
    }
    const controlsDisclosure = recordDialog.getByRole("button", { name: /控件快照/ });
    if (await controlsDisclosure.isVisible()) {
      await controlsDisclosure.click();
    }
    await recordDialog.getByRole("button", { name: /复现|载入/ }).first().click();
    await expect(recordDialog).toBeHidden();

    // Ref dock GalleryPickerPopover: open, switch scopes, pick generated output, then clear
    const refDockGalleryBtn = authedPage.locator('button[title="从图库选择输入图"]').first();
    await refDockGalleryBtn.click();
    const pickerPopover = authedPage.locator('[role="dialog"]').last();
    await expect(pickerPopover).toBeVisible();
    await pickerPopover.getByRole("tab", { name: "参考输入" }).or(pickerPopover.getByRole("button", { name: "参考输入" })).click();
    await pickerPopover.getByRole("tab", { name: "生成输出" }).or(pickerPopover.getByRole("button", { name: "生成输出" })).click();
    const pickThumb = pickerPopover.locator("button:has(img)").first();
    await expect(pickThumb).toBeVisible({ timeout: 10_000 });
    await pickThumb.click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已选用图片" })).toBeVisible();

    const clearFieldBtn = authedPage.locator('button[aria-label^="清空 "]').first();
    await expect(clearFieldBtn).toBeVisible();
    const clearLabel = await clearFieldBtn.getAttribute("aria-label");
    expect(clearLabel).toBeTruthy();
    await clearFieldBtn.click();
    await expect(authedPage.locator(`button[aria-label="${clearLabel ?? ""}"]`)).toBeHidden();
  });

  test("exercises NativeGalleryView (sync, upload, remote preview, stage input, extract prompts, vision, delete) and NativeModelLibrary", async ({
    harness,
    authedPage,
  }) => {
    harness.mockComfy.registerLora("e2e-gallery-style.safetensors");
    const remotePng = await harness.createTaggedPngFile("remote_a1111.png", {
      rgba: [120, 180, 240, 255],
      extraText: {
        parameters: "1girl, starlight sky, ribbon\nNegative prompt: worst quality, lowres\nSteps: 28, CFG scale: 5.5, Sampler: Euler a",
      },
    });
    harness.mockComfy.seedRemoteOutput("remote_a1111.png", remotePng.bytes);
    await connectColabViaEnvPopover(harness, authedPage);

    // Switch Studio subview to 图库 (NativeGalleryView)
    const subviewTabs = authedPage.getByRole("tablist", { name: "Studio 子视图" });
    await subviewTabs.getByRole("tab", { name: "图库" }).click();

    // Verify remote output item renders & loads via /remote-view, then Sync Cloud
    await expect(authedPage.getByText("remote_a1111.png").first()).toBeVisible({ timeout: 15_000 });
    const remoteCard = authedPage.getByRole("button", { name: /remote_a1111\.png/ }).first();
    await remoteCard.click();

    // Verify detail preview image loaded cleanly (naturalWidth > 0) and A1111 metadata parsed
    const detailImg = authedPage.locator('img[alt="remote_a1111.png"]').last();
    await expect(detailImg).toBeVisible();
    await expect
      .poll(() => detailImg.evaluate((el) => (el as HTMLImageElement).naturalWidth), { timeout: 10_000 })
      .toBeGreaterThan(0);
    await expect(authedPage.getByText("1girl, starlight sky, ribbon")).toBeVisible({ timeout: 10_000 });

    // Extract Prompts into active scene, then return to 图库
    await authedPage.getByRole("button", { name: "提取提示词" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已将图片元数据提示词追加到当前场景" })).toBeVisible();
    await expect(authedPage.getByText("starlight sky")).toBeVisible();

    await subviewTabs.getByRole("tab", { name: "图库" }).click();

    // Sync Cloud archives remote output locally
    await authedPage.getByRole("button", { name: "同步云端" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "同步完成" })).toBeVisible({ timeout: 15_000 });

    // Refresh & Search filter + empty state
    await authedPage.getByRole("button", { name: "刷新状态" }).click();
    const gallerySearch = authedPage.getByPlaceholder("搜索文件名或子目录…");
    await gallerySearch.fill("zzzz_missing_gallery_item");
    await expect(authedPage.getByText("当前目录暂无图片")).toBeVisible({ timeout: 10_000 });
    await gallerySearch.fill("");

    // Upload an image via NativeGalleryView Upload input -> switches to 参考输入 tab
    const uploadPng = await harness.createTempPngFile("gallery_upload.png", { rgba: [90, 210, 150, 255] });
    const uploadInput = authedPage.locator("label").filter({ hasText: "传图" }).locator('input[type="file"]');
    await uploadInput.setInputFiles(uploadPng.filePath);
    await expect(authedPage.getByRole("status").filter({ hasText: "已上传 gallery_upload.png" })).toBeVisible({ timeout: 10_000 });

    // Select uploaded input item, Set Input, Delete item -> empty state in input tab
    const uploadedCard = authedPage.locator("button:has(img)").first();
    await expect(uploadedCard).toBeVisible({ timeout: 10_000 });
    await uploadedCard.click();

    await authedPage.getByRole("button", { name: "设为输入图" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: /已设为输入图|已填充到/ })).toBeVisible();

    // Delete the uploaded stored item and confirm removal
    const deleteBtn = authedPage.locator("button").filter({ has: authedPage.locator("svg.lucide-trash-2") }).first();
    await expect(deleteBtn).toBeVisible();
    await deleteBtn.click();
    await expect(authedPage.getByRole("status").filter({ hasText: "图片已删除" })).toBeVisible({ timeout: 10_000 });

    // Switch back to 生成输出, select item, click 分析图片 (Send to Vision) -> navigates to Hub Vision
    await authedPage.getByRole("tab", { name: "生成输出" }).or(authedPage.getByRole("button", { name: "生成输出" })).click();
    const outputCard = authedPage.locator("button:has(img)").first();
    await expect(outputCard).toBeVisible({ timeout: 10_000 });
    await outputCard.click();
    await authedPage.getByRole("button", { name: "分析图片" }).click();
    await expect(authedPage.getByRole("tab", { name: "Hub" })).toHaveAttribute("aria-selected", "true", { timeout: 10_000 });

    // Return to Studio -> 模型库 (NativeModelLibrary)
    await authedPage.getByRole("tab", { name: "Studio" }).click();
    await subviewTabs.getByRole("tab", { name: "模型库" }).click();

    // LoRA tab: refresh, search, empty state, clear search, set Character LoRA & Style LoRA
    await authedPage.locator('button[title="刷新并探测在线实例模型"]').click();
    await expect(authedPage.getByText("e2e-gallery-style").first()).toBeVisible({ timeout: 10_000 });

    const modelSearch = authedPage.getByPlaceholder("按名称、路径或触发词筛选…");
    await modelSearch.fill("zzzz_no_such_model");
    await expect(authedPage.getByText("未找到可用模型")).toBeVisible();

    await modelSearch.fill("e2e-gallery-style");
    await authedPage.getByRole("button", { name: "设为角色 LoRA" }).first().click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已设为合集角色 LoRA" })).toBeVisible();
    await authedPage.getByRole("button", { name: "设为画风 LoRA" }).first().click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已设为合集画风 LoRA" })).toBeVisible();

    // Checkpoints tab: clear search, verify online checkpoints, set as collection checkpoint
    await modelSearch.fill("");
    await authedPage.getByRole("tab", { name: "底模 Checkpoints" }).or(authedPage.getByRole("button", { name: "底模 Checkpoints" })).click();
    await expect(authedPage.getByText("sim-ckpt-extra").first()).toBeVisible({ timeout: 10_000 });
    await authedPage.getByRole("button", { name: "设为合集底模" }).first().click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已设为合集共享底模" })).toBeVisible();
  });
});
