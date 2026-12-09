import path from "node:path";
import { expect, test } from "../src/fixtures.ts";

test.describe("09 Studio Deep Editor Controls", () => {
  test("exercises PresetLibraryModal, CollectionBaseEditor, SwapCharacterModal, CollectionRail, CollectionScenes & BundleModal", async ({
    harness,
    authedPage,
  }) => {
    // 1. PresetLibraryModal: create, edit description/style/negative, apply to collection, delete a second preset
    await authedPage.getByRole("button", { name: "基底预设" }).click();
    const presetDialog = authedPage.getByRole("dialog");
    await expect(presetDialog).toBeVisible();

    await presetDialog.getByRole("button", { name: "新建预设" }).click();
    await presetDialog.getByPlaceholder("例如 Illus VPred 通用底").fill("E2E Base Style");
    await presetDialog.getByPlaceholder("可选描述").fill("Crisp anime baseline");
    const presetTextareas = presetDialog.locator("textarea");
    await presetTextareas.nth(0).fill("masterpiece, best quality, crisp lighting");
    await presetTextareas.nth(1).fill("lowres, bad anatomy, watermark");
    await presetDialog.getByRole("button", { name: "保存预设" }).click();
    await expect(presetDialog.getByRole("button", { name: /E2E Base Style/ })).toBeVisible();

    // Create & delete a disposable preset
    await presetDialog.getByRole("button", { name: "新建预设" }).click();
    await presetDialog.getByPlaceholder("例如 Illus VPred 通用底").fill("Disposable Preset");
    await presetDialog.getByRole("button", { name: "保存预设" }).click();
    await expect(presetDialog.getByRole("button", { name: /Disposable Preset/ })).toBeVisible();
    await presetDialog.getByRole("button", { name: "删除预设" }).click();
    await expect(presetDialog.getByRole("button", { name: /Disposable Preset/ })).toHaveCount(0);

    // Select E2E Base Style and apply to current collection
    await presetDialog.getByRole("button", { name: /E2E Base Style/ }).click();
    await presetDialog.getByRole("button", { name: "应用到当前合集" }).click();
    await expect(presetDialog).toBeHidden();

    // 2. CollectionBaseEditor: rename, select preset/workflow, shared LoRA weights & all 5 shared layers
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    await expect(colDialog).toBeVisible();
    await colDialog.locator("#collection-settings-title").fill("Alpha Character Set");

    const wfCombo = colDialog.getByRole("combobox").nth(1);
    await wfCombo.click();
    await authedPage.getByRole("option", { name: /CunnyLite/i }).click();

    // Adjust shared Character/Style/Wash LoRA strength inputs when exposed by workflow schema
    const charWeight = colDialog.getByRole("spinbutton", { name: "角色 LoRA 权重" });
    if (await charWeight.isVisible()) {
      await charWeight.fill("0.85");
    }
    const styleWeight = colDialog.getByRole("spinbutton", { name: "画风 LoRA 权重" });
    if (await styleWeight.isVisible()) {
      await styleWeight.fill("0.65");
    }
    const washWeight = colDialog.getByRole("spinbutton", { name: "洗平 LoRA 权重" });
    if (await washWeight.isVisible()) {
      await washWeight.fill("0.4");
    }

    // Add, toggle, and delete tokens across the 5 shared tag layers
    const sharedLayers: Array<[string, string]> = [
      ["合集触发词", "alice_trig"],
      ["合集画风", "cel shading"],
      ["角色特征", "long silver hair"],
      ["常驻服装", "sailor dress"],
      ["合集负面词", "extra fingers"],
    ];
    for (const [layerLabel, tag] of sharedLayers) {
      await colDialog.getByRole("button", { name: `添加到 ${layerLabel}` }).click();
      const input = colDialog.getByPlaceholder(`添加到 ${layerLabel}…`);
      await input.fill(`${tag}, temp_${layerLabel}`);
      await input.press("Enter");
      const tagBtn = colDialog.getByRole("button", { name: tag, exact: true });
      await expect(tagBtn).toBeVisible();
      // Toggle disabled -> re-enabled
      await tagBtn.click();
      await tagBtn.click();
      // Delete the temporary sibling tag
      const tempChip = colDialog.locator("span").filter({ hasText: `temp_${layerLabel}` }).first();
      await tempChip.locator("button").last().click();
      await expect(colDialog.getByRole("button", { name: `temp_${layerLabel}`, exact: true })).toHaveCount(0);
    }

    await colDialog.getByRole("button", { name: "关闭" }).click();
    await expect(colDialog).toBeHidden();

    // 3. CollectionScenes: folders (create, rename, organize scene + label, filter by label & search, duplicate/delete scene, dissolve)
    await authedPage.getByRole("button", { name: "新建场景文件夹" }).click();
    const folderDialog = authedPage.getByRole("dialog");
    await folderDialog.getByLabel("文件夹名称").fill("Outdoor Shots");
    await folderDialog.getByRole("button", { name: "应用" }).click();
    await expect(authedPage.getByText("Outdoor Shots")).toBeVisible();

    await authedPage.getByRole("button", { name: "文件夹操作 · Outdoor Shots" }).click();
    await authedPage.getByRole("menuitem", { name: "重命名文件夹" }).click();
    const renameFolderDialog = authedPage.getByRole("dialog");
    await renameFolderDialog.getByLabel("文件夹名称").fill("Sunset Arc");
    await renameFolderDialog.getByRole("button", { name: "应用" }).click();
    await expect(authedPage.getByText("Sunset Arc")).toBeVisible();

    // Organize active scene into Sunset Arc folder with label "heroine"
    await authedPage.locator('button[aria-label^="场景操作 · "]').first().click();
    await authedPage.getByRole("menuitem", { name: "整理场景" }).click();
    const orgDialog = authedPage.getByRole("dialog");
    await orgDialog.getByRole("combobox").click();
    await authedPage.getByRole("option", { name: "Sunset Arc" }).click();
    await orgDialog.getByPlaceholder("添加场景标签").fill("heroine");
    await orgDialog.getByRole("button", { name: "添加" }).click();
    await orgDialog.getByRole("button", { name: "应用" }).click();
    await expect(orgDialog).toBeHidden();

    // Duplicate & delete scene via scene menu
    await authedPage.locator('button[aria-label^="场景操作 · "]').first().click();
    await authedPage.getByRole("menuitem", { name: "复制场景" }).click();
    await expect(authedPage.getByText("场景 (2)")).toBeVisible();

    // Filter scenes by label & search
    await authedPage.getByRole("button", { name: "按场景标签筛选" }).click();
    await authedPage.getByRole("menuitem", { name: "heroine" }).click();
    await authedPage.getByRole("button", { name: "清除标签筛选 · heroine" }).click();

    await authedPage.getByRole("button", { name: "搜索场景、文件夹或标签…" }).click();
    const sceneSearch = authedPage.getByPlaceholder("搜索场景、文件夹或标签…");
    await sceneSearch.fill("zzzz_missing_scene");
    await expect(authedPage.getByText("没有符合条件的场景")).toBeVisible();
    await sceneSearch.fill("");

    // Delete duplicated scene & dissolve folder
    await authedPage.locator('button[aria-label^="场景操作 · "]').nth(1).click();
    await authedPage.getByRole("menuitem", { name: "删除场景" }).click();
    await expect(authedPage.getByText("场景 (1)")).toBeVisible();

    await authedPage.getByRole("button", { name: "文件夹操作 · Sunset Arc" }).click();
    await authedPage.getByRole("menuitem", { name: "解散文件夹" }).click();
    await expect(authedPage.getByText("Sunset Arc")).toHaveCount(0);

    // 4. CollectionRail: duplicate collection, SwapCharacterModal, search filter, delete collection
    await authedPage.getByRole("button", { name: "复制当前合集" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制当前合集" })).toBeVisible();

    await authedPage.getByRole("button", { name: "换角色复制合集" }).click();
    const swapDialog = authedPage.getByRole("dialog");
    await expect(swapDialog).toBeVisible();
    await swapDialog.getByPlaceholder("输入新合集名称").fill("Beta Swapped Set");
    await swapDialog.locator('input[type="number"]').fill("0.9");
    await swapDialog.getByPlaceholder("搜索角色 LoRA 或触发词…").fill("None");
    await swapDialog.getByPlaceholder("逗号分隔触发词…").fill("beta_trig");
    await swapDialog.getByPlaceholder("发色、瞳色、发型、体型等稳定特征…").fill("short dark hair, emerald eyes");
    await swapDialog.getByRole("tab", { name: "清空或替换" }).or(swapDialog.getByRole("button", { name: "清空或替换" })).click();
    await swapDialog.getByPlaceholder("留空即清空常驻服装，或输入新的默认服装词条…").fill("black jacket");
    await swapDialog.getByRole("button", { name: "创建换角合集" }).click();
    await expect(swapDialog).toBeHidden();
    await expect(authedPage.getByRole("button", { name: /Beta Swapped Set/ })).toBeVisible();

    // Collection search filter in rail
    await authedPage.getByRole("button", { name: "筛选合集…" }).click();
    const colSearch = authedPage.getByPlaceholder("筛选合集…");
    await colSearch.fill("Beta Swapped");
    await expect(authedPage.getByRole("button", { name: /Beta Swapped Set/ })).toBeVisible();
    await colSearch.fill("");

    // Delete active Beta Swapped Set collection
    const activeColRow = authedPage.getByRole("button", { name: /Beta Swapped Set/ }).locator("..");
    await activeColRow.hover();
    await activeColRow.getByRole("button", { name: "删除合集" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "合集已删除" })).toBeVisible();

    // 5. BundleModal: export, toggle copy/skip collisions, import with skip, and invalid bundle error
    await authedPage.getByRole("button", { name: "导入导出" }).click();
    const bundleDialog = authedPage.getByRole("dialog");
    await expect(bundleDialog).toBeVisible();
    const [download] = await Promise.all([
      authedPage.waitForEvent("download"),
      bundleDialog.getByRole("button", { name: "下载 Bundle JSON" }).click(),
    ]);
    const bundlePath = path.join(harness.tmpRoot, "e2e_bundle.json");
    await download.saveAs(bundlePath);

    await bundleDialog.getByRole("tab", { name: "跳过已存在项" }).or(bundleDialog.getByRole("button", { name: "跳过已存在项" })).click();
    await bundleDialog.locator('input[type="file"]').setInputFiles(bundlePath);
    await expect(bundleDialog).toBeHidden();
    await expect(authedPage.getByRole("status").filter({ hasText: "导入完成" })).toBeVisible();

    // Re-open BundleModal and upload invalid JSON file -> error toast (locator ignores Radix aria-hidden while modal stays open)
    const badBundle = await harness.createCorruptFile("bad_bundle.json", "{ not valid json");
    await authedPage.getByRole("button", { name: "导入导出" }).click();
    const badDialog = authedPage.getByRole("dialog");
    await badDialog.locator('input[type="file"]').setInputFiles(badBundle.filePath);
    await expect(authedPage.locator('[role="alert"]')).toBeVisible({ timeout: 10_000 });
    await authedPage.keyboard.press("Escape");
  });

  test("exercises SceneWorkspace, QuickAddInput, TagSectionCard, TokenPopover, Inherited, Wardrobe, Compiled, Diagnostics, LintRules & TagDiscovery", async ({
    harness,
    authedPage,
  }) => {
    // Seed a shared collection tag so InheritedContextStrip renders
    await authedPage.getByRole("button", { name: "合集设置" }).click();
    const colDialog = authedPage.getByRole("dialog");
    await colDialog.getByRole("button", { name: "添加到 角色特征" }).click();
    const sharedCharInput = colDialog.getByPlaceholder("添加到 角色特征…");
    await sharedCharInput.fill("long blonde hair");
    await sharedCharInput.press("Enter");
    await colDialog.getByRole("button", { name: "关闭" }).click();

    // 1. Scene title edit, Undo & Redo, Add Group, Scene Negative
    const sceneTitleInput = authedPage.getByRole("textbox", { name: "场景名称" });
    await sceneTitleInput.fill("Moonlit Rooftop");
    await expect(sceneTitleInput).toHaveValue("Moonlit Rooftop");

    const undoBtn = authedPage.locator('button[title="撤销"]');
    const redoBtn = authedPage.locator('button[title="重做"]');
    await expect(undoBtn).toBeEnabled();
    await undoBtn.click();
    await expect(sceneTitleInput).not.toHaveValue("Moonlit Rooftop");
    await expect(redoBtn).toBeEnabled();
    await redoBtn.click();
    await expect(sceneTitleInput).toHaveValue("Moonlit Rooftop");

    await authedPage.getByRole("button", { name: "添加分组" }).click();
    await expect(authedPage.getByRole("button", { name: /^分组 \d+$/ })).toBeVisible();

    await authedPage.getByRole("button", { name: "添加本场景负面词" }).click();
    const negInput = authedPage.getByPlaceholder("添加本场景负面词…");
    await negInput.fill("blurry, text");
    await negInput.press("Enter");
    await expect(authedPage.getByRole("button", { name: /blurry/ })).toBeVisible();

    // 2. QuickAddInput keyboard navigation (ArrowDown / Escape / Tab) & click candidate
    await authedPage.getByRole("button", { name: /添加词条 · 角色神态/ }).click();
    const quickInput = authedPage.getByPlaceholder("输入英文或中文标签，逗号分隔多个，回车添加…").first();
    await quickInput.fill("blue_ey");
    const firstCandidate = authedPage.locator("button").filter({ hasText: "blue eyes" }).first();
    await expect(firstCandidate).toBeVisible({ timeout: 10_000 });
    await quickInput.press("ArrowDown");
    await quickInput.press("Escape");
    await expect(firstCandidate).toBeHidden();
    // Re-type and accept via Tab
    await quickInput.fill("smile");
    await expect(authedPage.locator("button").filter({ hasText: "smile" }).first()).toBeVisible({ timeout: 10_000 });
    await quickInput.press("Tab");
    await expect(authedPage.getByRole("button", { name: /smile/ }).first()).toBeVisible();

    // Click candidate directly
    await quickInput.fill("starry_sk");
    const starryCandidate = authedPage.locator("button").filter({ hasText: "starry sky" }).first();
    await expect(starryCandidate).toBeVisible({ timeout: 10_000 });
    await starryCandidate.click();
    await expect(authedPage.getByRole("button", { name: /starry sky/ }).first()).toBeVisible();

    // 3. TagSectionCard: double-click rename, enable switch, group menu (copy, move, delete)
    const addedGroupTitle = authedPage.getByRole("button", { name: /^分组 \d+$/ }).first();
    await addedGroupTitle.dblclick();
    const renameInput = authedPage.locator('input[value^="分组 "]').first();
    await renameInput.fill("Lighting FX");
    await authedPage.keyboard.press("Enter");
    await expect(authedPage.getByRole("button", { name: "Lighting FX", exact: true })).toBeVisible();

    const enableGroupSwitch = authedPage.getByRole("switch", { name: "启用分组 Lighting FX" });
    await enableGroupSwitch.click();
    await expect(enableGroupSwitch).toHaveAttribute("aria-checked", "false");
    await enableGroupSwitch.click();
    await expect(enableGroupSwitch).toHaveAttribute("aria-checked", "true");

    const lightingCard = authedPage.getByRole("button", { name: "Lighting FX", exact: true }).locator("xpath=ancestor::div[contains(@class,'rounded-xl')][1]");
    await lightingCard.getByRole("button", { name: "分组菜单" }).click();
    await authedPage.getByRole("menuitem", { name: "复制本组文本" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制分组词条" })).toBeVisible();

    await lightingCard.getByRole("button", { name: "分组菜单" }).click();
    await authedPage.getByRole("menuitem", { name: "上移分组" }).click();

    await lightingCard.getByRole("button", { name: "分组菜单" }).click();
    await authedPage.getByRole("menuitem", { name: "删除分组" }).click();
    await expect(authedPage.getByRole("button", { name: "Lighting FX", exact: true })).toHaveCount(0);

    // 4. Right-click ContextMenu on token (weight +0.1, weight -0.1, disable/enable, copy) & TokenPopover (text, weight, move, redact, delete)
    const starryToken = authedPage.locator("button[data-token-id]").filter({ hasText: "starry sky" }).first();
    await starryToken.click({ button: "right" });
    await authedPage.getByRole("menuitem", { name: "权重 +0.1" }).click();
    await expect(starryToken).toContainText("1.1×");

    await starryToken.click({ button: "right" });
    await authedPage.getByRole("menuitem", { name: "权重 -0.1" }).click();
    await expect(starryToken).not.toContainText("1.1×");

    await starryToken.click({ button: "right" });
    await authedPage.getByRole("menuitem", { name: "停用词条" }).click();
    await starryToken.click({ button: "right" });
    await authedPage.getByRole("menuitem", { name: "启用词条" }).click();

    await starryToken.click({ button: "right" });
    await authedPage.getByRole("menuitem", { name: "复制原文" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制词条" })).toBeVisible();

    // TokenPopover: edit weight preset, custom weight, redact/unredact, move to negative, delete
    await starryToken.click();
    const tokenPop = authedPage.getByRole("dialog", { name: "编辑词条" });
    await expect(tokenPop).toBeVisible();
    await tokenPop.getByRole("button", { name: "1.2×" }).click();
    await expect(starryToken).toContainText("1.2×");
    await tokenPop.getByLabel("权重调节").fill("1.35");
    await tokenPop.getByRole("button", { name: "应用" }).click();
    await tokenPop.getByRole("button", { name: "保密" }).click();
    await expect(authedPage.locator("button[data-token-id]").filter({ hasText: "•••" }).first()).toBeVisible();
    await tokenPop.getByRole("button", { name: "取消保密" }).click();
    await tokenPop.getByRole("button", { name: "删除词条" }).click();
    await expect(authedPage.locator("button[data-token-id]").filter({ hasText: "starry sky" })).toHaveCount(0);

    // 5. InheritedContextStrip: expand and mute/restore inherited tag
    const inheritedTrigger = authedPage.getByRole("button", { name: /继承来自预设与合集的共享词条/ });
    await expect(inheritedTrigger).toBeVisible();
    await inheritedTrigger.click();
    const inheritedTagBtn = authedPage.locator("button[data-token-id]").filter({ hasText: "long blonde hair" }).first();
    await expect(inheritedTagBtn).toBeVisible();
    await inheritedTagBtn.click();
    await expect(inheritedTrigger).toContainText("屏蔽 1");
    await inheritedTagBtn.click();
    await expect(inheritedTrigger).not.toContainText("屏蔽 1");

    // 6. WardrobeOverrideBar: patch -> add tag -> replace -> inherit
    const wardrobeTablist = authedPage.getByRole("tablist", { name: "场景服装继承模式" });
    await wardrobeTablist.getByRole("tab", { name: "追加修饰" }).click();
    await authedPage.getByRole("button", { name: "添加服装词条" }).click();
    const wardrobeInput = authedPage.getByPlaceholder("输入追加服装词条…");
    await wardrobeInput.fill("red scarf");
    await wardrobeInput.press("Enter");
    await expect(authedPage.locator("button[data-token-id]").filter({ hasText: "red scarf" }).first()).toBeVisible();
    await wardrobeTablist.getByRole("tab", { name: "场景替换" }).click();
    await wardrobeTablist.getByRole("tab", { name: "继承常驻" }).click();

    // 7. CompiledPreviewDrawer: expand, assert compiled text, copy positive & negative, collapse
    await authedPage.getByRole("button", { name: "查看原文" }).click();
    await expect(authedPage.locator("pre").filter({ hasText: "long blonde hair" }).first()).toBeVisible();
    await authedPage.getByRole("button", { name: "复制正面" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制正面提示词" })).toBeVisible();
    await authedPage.getByRole("button", { name: "复制负面" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已复制负面提示词" })).toBeVisible();
    await authedPage.getByRole("button", { name: "收起原文" }).click();

    // 8. DiagnosticsPopoverButton + LintRulesModal (locate, mute/disable, suggestion, whitelist, custom rules)
    await authedPage.getByRole("button", { name: /添加词条 · 角色神态/ }).click();
    await quickInput.fill("1girl, solo, 2girls, e2e_diag_custom_wl");
    await quickInput.press("Enter");

    const diagTrigger = authedPage.locator('button[title="点击查看或处理提示词诊断"]');
    await expect(diagTrigger).toContainText(/异常|冲突|提醒|提示/, { timeout: 10_000 });
    await diagTrigger.click();
    const diagPop = authedPage.locator('[role="dialog"]').last();
    await expect(diagPop).toBeVisible();

    // Toggle lint checkbox off then back on
    const lintCheck = diagPop.getByRole("checkbox");
    await lintCheck.uncheck();
    await expect(diagPop.getByText(/全部通过/)).toBeVisible();
    await lintCheck.check();
    await expect(diagPop.getByText(/冲突|未收录|互斥/).first()).toBeVisible();

    // Add unknown tag to whitelist from Diagnostics UI and confirm persisted in GET /api/dictionary/custom-tags
    const wlBtn = diagPop.getByRole("button", { name: "加入白名单" }).last();
    await expect(wlBtn).toBeVisible({ timeout: 10_000 });
    await wlBtn.click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已加入白名单: e2e_diag_custom_wl" })).toBeVisible();
    const customTags = await harness.apiJson<{ entries: Array<{ canonical: string }> }>("/api/dictionary/custom-tags");
    expect(customTags.entries.some((e) => e.canonical === "e2e_diag_custom_wl")).toBe(true);

    // Disable conflicting tag via diagnostics action button
    const disableDiagBtn = diagPop.locator('button[aria-label^="停用该词条 "]').first();
    if (await disableDiagBtn.isVisible()) {
      await disableDiagBtn.click();
    }

    // Open LintRulesModal from diagnostics popover: edit exempt patterns, add/toggle/delete rule, save
    await diagPop.getByRole("button", { name: "自定义检查规则" }).click();
    const rulesDialog = authedPage.getByRole("dialog");
    await expect(rulesDialog).toBeVisible();
    await rulesDialog.getByPlaceholder("规则名称").fill("E2E Hat Conflict");
    await rulesDialog.getByPlaceholder("互斥词条，逗号分隔").fill("beret, witch hat");
    await rulesDialog.getByRole("button", { name: "添加到列表" }).click();
    await expect(rulesDialog.getByText("E2E Hat Conflict")).toBeVisible();

    const customRuleSwitch = rulesDialog.getByRole("switch").last();
    await customRuleSwitch.click();
    await customRuleSwitch.click();
    await rulesDialog.getByRole("button", { name: "保存规则" }).click();
    await expect(rulesDialog).toBeHidden();
    await expect(authedPage.getByRole("status").filter({ hasText: "冲突检测规则已保存" })).toBeVisible();

    // 9. TagDiscoveryPanel: Prefer LLM & Allow Adult Tags switches, offline decompose, insert group/tag, dictionary category pills
    const subviewTabs = authedPage.getByRole("tablist", { name: "Studio 子视图" });
    await subviewTabs.getByRole("tab", { name: "配词与词典" }).click();

    const preferLlmSwitch = authedPage.locator("label").filter({ hasText: "优先 LLM" }).getByRole("switch");
    await preferLlmSwitch.click();
    const adultSwitch = authedPage.locator("label").filter({ hasText: "允许成人词" }).getByRole("switch");
    await adultSwitch.click();

    await authedPage
      .getByPlaceholder("例如：黄昏夕阳下的少女，白衬衫配百褶短裙，站在天台逆光回头看向镜头，画面不要多余路人…")
      .fill("1girl blue eyes school uniform");
    await authedPage.getByRole("button", { name: "生成分组词条" }).click();
    const insertGroupBtn = authedPage.getByRole("button", { name: "整组插入" }).first();
    await expect(insertGroupBtn).toBeVisible({ timeout: 10_000 });
    await insertGroupBtn.click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已添加" })).toBeVisible();

    // Offline dictionary category filter pills & click result to insert
    await authedPage.getByRole("button", { name: "通用", exact: true }).click();
    await authedPage.getByRole("button", { name: "全部", exact: true }).click();
    const dictSearch = authedPage.getByPlaceholder("输入英文词、多词组合、@画师、别名或中文释义…");
    await dictSearch.fill("ponytail");
    const ponytailHit = authedPage.getByRole("button", { name: /ponytail/i }).first();
    await expect(ponytailHit).toBeVisible({ timeout: 10_000 });
    await ponytailHit.click();
    await expect(authedPage.getByRole("status").filter({ hasText: "已添加" })).toBeVisible();
  });
});
