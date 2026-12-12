import { expect, test } from "../src/fixtures.ts";

test.describe("01 Shell, Cookie Auth, Preferences, Shortcuts & Error Surface", () => {
  test("authenticates via #token hash into HttpOnly session cookie and rejects unauthenticated API calls", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 401/i);

    const unauthResp = await harness.api("/api/system/info", { token: null });
    expect(unauthResp.status).toBe(401);

    const wrongTokenResp = await harness.api("/api/system/info", { token: "wrong-token" });
    expect(wrongTokenResp.status).toBe(401);

    const cookies = await authedPage.context().cookies(harness.baseUrl);
    const sessionCookie = cookies.find((c) => c.httpOnly);
    expect(sessionCookie).toBeTruthy();

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await expect(authedPage.getByRole("tab", { name: "Studio" })).toBeVisible();
    await expect(authedPage.getByRole("tab", { name: "Hub" })).toBeVisible();

    const sysInfo = await harness.apiJson<{ version: string; apiVersion: number }>("/api/system/info");
    expect(sysInfo.apiVersion).toBeGreaterThanOrEqual(2);
  });

  test("exercises Studio/Hub sidebars, keyboard shortcuts, popstate navigation, NSFW shield, and all Preferences pages", async ({
    authedPage,
  }) => {
    // Studio sidebar toggle collapses and expands CollectionRail
    await expect(authedPage.getByRole("button", { name: "新建合集" })).toBeVisible();
    await authedPage.getByRole("button", { name: "切换侧栏" }).click();
    await expect(authedPage.getByRole("button", { name: "新建合集" })).toBeHidden();
    await authedPage.getByRole("button", { name: "切换侧栏" }).click();
    await expect(authedPage.getByRole("button", { name: "新建合集" })).toBeVisible();

    // Keyboard shortcuts: Ctrl+2 -> Hub, Ctrl+1 -> Studio, Ctrl+K -> TerminalTray
    await authedPage.keyboard.press("Control+2");
    await expect(authedPage.getByRole("button", { name: "素材与视觉" })).toBeVisible();
    await expect(authedPage.getByRole("button", { name: "运行历史" })).toBeVisible();
    await expect(authedPage.getByRole("button", { name: "LoRA 工坊" })).toBeVisible();
    await expect(authedPage.getByRole("button", { name: "算力与实例" })).toBeVisible();

    await authedPage.getByRole("button", { name: "运行历史" }).click();
    await expect(authedPage.getByPlaceholder("搜索标题、工作流、实例或提示词")).toBeVisible();

    // Hub sidebar toggle
    await authedPage.getByRole("button", { name: "切换侧栏" }).click();
    await expect(authedPage.getByRole("button", { name: "算力与实例" })).toBeHidden();
    await authedPage.getByRole("button", { name: "切换侧栏" }).click();
    await expect(authedPage.getByRole("button", { name: "算力与实例" })).toBeVisible();

    // Ctrl+1 back to Studio, then browser popstate back/forward
    await authedPage.keyboard.press("Control+1");
    await expect(authedPage.getByRole("button", { name: "新建合集" })).toBeVisible();

    await authedPage.goBack();
    await expect(authedPage.getByPlaceholder("搜索标题、工作流、实例或提示词")).toBeVisible();
    await authedPage.goForward();
    await expect(authedPage.getByRole("button", { name: "新建合集" })).toBeVisible();

    // Ctrl+K toggles TerminalTray floating console
    const terminalRegion = authedPage.getByRole("region", { name: "任务终端" });
    await authedPage.keyboard.press("Control+k");
    await expect(terminalRegion).toBeVisible();
    await authedPage.keyboard.press("Control+k");
    await expect(terminalRegion).toBeHidden();

    // NSFW shield toggle
    const nsfwToggle = authedPage
      .getByRole("switch", { name: "显示 NSFW 内容" })
      .or(authedPage.getByRole("button", { name: "显示 NSFW 内容" }));
    await nsfwToggle.click();

    // Open Preferences dialog and test Appearance modes, Palette, Accent
    await authedPage.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = authedPage.getByRole("dialog");
    await expect(dialog).toBeVisible();

    await dialog.getByRole("tab", { name: "浅色" }).or(dialog.getByRole("button", { name: "浅色" })).click();
    await dialog.getByRole("tab", { name: "跟随系统" }).or(dialog.getByRole("button", { name: "跟随系统" })).click();
    await dialog.getByRole("tab", { name: "深色" }).or(dialog.getByRole("button", { name: "深色" })).click();

    await dialog.getByRole("button", { name: "冷色岩灰" }).click();
    await dialog.getByRole("button", { name: "靛紫" }).click();

    // Language page: toggle English -> zh-CN and toggle Show Tag Translations switch
    await dialog.getByRole("button", { name: "界面语言" }).click();
    await dialog.getByRole("button", { name: "English" }).or(dialog.getByRole("tab", { name: "English" })).click();
    await expect(dialog.getByRole("heading", { name: "Language" })).toBeVisible();
    await dialog.getByRole("button", { name: "简体中文" }).or(dialog.getByRole("tab", { name: "简体中文" })).click();
    await expect(dialog.getByRole("heading", { name: "界面语言" })).toBeVisible();

    const tagTransSwitch = dialog.getByRole("switch", { name: "中文辅助解释" });
    await expect(tagTransSwitch).toHaveAttribute("aria-checked", "true");
    await tagTransSwitch.click();
    await expect(tagTransSwitch).toHaveAttribute("aria-checked", "false");

    // Typography page: FontComboboxes, body size, mono/tag size sliders & live preview
    await dialog.getByRole("button", { name: "字体排版" }).click();
    await expect(dialog.getByText(/界面正文示例/)).toBeVisible();
    await expect(dialog.getByText(/epoch 24\/54/)).toBeVisible();
    // With Show Tag Translations off, Chinese helper text "少女" is hidden in preview
    await expect(dialog.locator(".app-preferences__sample-tags")).not.toContainText("少女");

    // Pick UI font preset via FontCombobox
    await dialog.getByRole("button", { name: /界面正文字体/ }).click();
    await authedPage.getByRole("option", { name: "Inter / Geist" }).click();
    await expect(authedPage.getByRole("listbox")).toBeHidden();
    await expect(dialog.getByRole("button", { name: /界面正文字体 Inter \/ Geist/ })).toBeVisible();

    // Pick Mono font preset via FontCombobox (scope to 字体预设 group to avoid system font duplicates)
    await dialog.getByRole("button", { name: /代码与终端字体/ }).click();
    await authedPage
      .getByRole("group", { name: "字体预设" })
      .getByRole("option", { name: "JetBrains Mono", exact: true })
      .click();
    await expect(authedPage.getByRole("listbox")).toBeHidden();
    await expect(dialog.getByRole("button", { name: /代码与终端字体 JetBrains Mono/ })).toBeVisible();

    // Pick Tag font custom typed family via FontCombobox
    await dialog.getByRole("button", { name: /Tag 标签字体/ }).click();
    const tagFontDialog = authedPage.getByRole("dialog", { name: "Tag 标签字体" });
    const fontSearch = tagFontDialog.getByRole("combobox", { name: "搜索或输入字体名" });
    await fontSearch.fill("E2E Custom Sans");
    await fontSearch.press("Enter");
    await expect(tagFontDialog).toBeHidden();
    await expect(dialog.getByRole("button", { name: /Tag 标签字体 E2E Custom Sans/ })).toBeVisible();

    // Body size segmented control
    await dialog.getByRole("tab", { name: "宽松" }).or(dialog.getByRole("button", { name: "宽松" })).click();

    // Mono & Tag size sliders via keyboard ArrowRight
    const monoSlider = dialog.getByRole("slider", { name: "终端字号" });
    await monoSlider.focus();
    const beforeMono = await monoSlider.getAttribute("aria-valuenow");
    await authedPage.keyboard.press("ArrowRight");
    await expect(monoSlider).not.toHaveAttribute("aria-valuenow", beforeMono ?? "");

    const tagSlider = dialog.getByRole("slider", { name: "标签字号" });
    await tagSlider.focus();
    const beforeTag = await tagSlider.getAttribute("aria-valuenow");
    await authedPage.keyboard.press("ArrowRight");
    await expect(tagSlider).not.toHaveAttribute("aria-valuenow", beforeTag ?? "");

    // Preferences search filter + empty search state
    const prefSearch = dialog.getByRole("searchbox", { name: "搜索设置" }).or(dialog.getByPlaceholder("搜索设置"));
    await prefSearch.fill("强调色");
    await expect(dialog.getByRole("button", { name: "主题与配色" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "字体排版" })).toBeHidden();

    await prefSearch.fill("zzzz_no_such_setting_xyz");
    await expect(dialog.getByText("没有匹配的设置")).toBeVisible();
    await prefSearch.fill("");

    await authedPage.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Reload and verify persisted palette, accent, Show Tag Translations off, and typography choices
    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "设置", exact: true }).click();
    const reloadedDialog = authedPage.getByRole("dialog");
    await expect(reloadedDialog.getByRole("button", { name: "冷色岩灰" })).toHaveAttribute("aria-pressed", "true");
    await expect(reloadedDialog.getByRole("button", { name: "靛紫" })).toHaveAttribute("aria-pressed", "true");

    await reloadedDialog.getByRole("button", { name: "界面语言" }).click();
    await expect(reloadedDialog.getByRole("switch", { name: "中文辅助解释" })).toHaveAttribute("aria-checked", "false");
    // Re-enable tag translations for cleanliness
    await reloadedDialog.getByRole("switch", { name: "中文辅助解释" }).click();
    await expect(reloadedDialog.getByRole("switch", { name: "中文辅助解释" })).toHaveAttribute("aria-checked", "true");

    await reloadedDialog.getByRole("button", { name: "字体排版" }).click();
    await expect(reloadedDialog.getByRole("button", { name: /界面正文字体 Inter \/ Geist/ })).toBeVisible();
    await expect(reloadedDialog.getByRole("button", { name: /代码与终端字体 JetBrains Mono/ })).toBeVisible();
    await expect(reloadedDialog.getByRole("button", { name: /Tag 标签字体 E2E Custom Sans/ })).toBeVisible();
    await authedPage.keyboard.press("Escape");
  });

  test("exercises LLM settings, error toast -> ErrorDetailDialog, invalid JSON fallback, and custom dictionary whitelist", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 502|status of 500|Failed to load resource/i);
    errorAllowlist.allowHttpStatus5xx.push(/\/api\/studio\/intelligence\/llm-settings\/test/);
    harness.mockExternal.expectedLlmApiKey = "e2e-secret-llm-key";

    await authedPage.getByText("配词与词典").click();
    await authedPage.getByText("OpenAI 兼容接口设置").click();

    await authedPage.getByPlaceholder("Base URL (https://.../v1)").fill(`${harness.mockExternal.baseUrl}/v1`);
    await authedPage.getByPlaceholder("模型名 (如 gpt-4o-mini)").fill("gpt-sim-1");
    await authedPage.getByPlaceholder("API Key (可留空)").fill("e2e-secret-llm-key");

    const enableRow = authedPage.locator("div").filter({ hasText: /^启用 OpenAI 兼容接口进行场景拆词$/ }).first();
    await enableRow.locator("..").getByRole("switch").click();

    await authedPage.getByRole("button", { name: "保存配置" }).click();
    await expect(authedPage.getByPlaceholder(/已保存密钥/)).toBeVisible();

    await authedPage.getByRole("button", { name: "测试连通性" }).click();
    await expect.poll(() => harness.mockExternal.llmRequests.length).toBeGreaterThan(0);

    const saved = await harness.apiJson<{ enabled: boolean; baseUrl: string; model: string; hasApiKey: boolean }>(
      "/api/studio/intelligence/llm-settings",
    );
    expect(saved.enabled).toBe(true);
    expect(saved.baseUrl).toBe(`${harness.mockExternal.baseUrl}/v1`);
    expect(saved.model).toBe("gpt-sim-1");
    expect(saved.hasApiKey).toBe(true);

    // Trigger error toast (empty description on scene-to-tags) -> click to open ErrorDetailDialog (copy + close)
    await authedPage.getByRole("button", { name: "生成分组词条" }).click();
    const errorToast = authedPage.getByRole("alert");
    await expect(errorToast).toBeVisible({ timeout: 10_000 });
    await errorToast.getByRole("button", { name: "查看详情" }).click();

    const errDialog = authedPage.getByRole("dialog");
    await expect(errDialog).toBeVisible();
    await errDialog.getByRole("button", { name: /复制完整信息|已复制/ }).click();
    await errDialog.getByRole("button", { name: "关闭" }).first().click();
    await expect(errDialog).toBeHidden();

    // Inject HTTP 502 on LLM endpoint -> test connection should report error alert (currently surfaces status toast; keep strict alert check to expose bug if TagDiscoveryPanel ignores res.ok === false)
    harness.mockExternal.llmErrorStatus = 502;
    await authedPage.getByRole("button", { name: "测试连通性" }).click();
    await expect(authedPage.getByRole("alert")).toContainText(/502/, { timeout: 10_000 });

    // Reset HTTP 502 and inject invalid JSON on chat completions -> graceful offline fallback notice
    harness.mockExternal.llmErrorStatus = null;
    harness.mockExternal.llmInvalidJson = true;
    await authedPage
      .getByPlaceholder("例如：黄昏夕阳下的少女，白衬衫配百褶短裙，站在天台逆光回头看向镜头，画面不要多余路人…")
      .fill("1girl standing in sunset school uniform");
    await authedPage.getByRole("button", { name: "生成分组词条" }).click();
    await expect(authedPage.getByRole("status").filter({ hasText: /降级|离线|fallback/i })).toBeVisible({ timeout: 10_000 });
    harness.mockExternal.llmInvalidJson = false;

    // Custom Tags / Whitelist round-trip using Wave 2 WhitelistTagResponse + GET /api/dictionary/custom-tags
    const customTag = "e2e_custom_luminescence_tag";
    const whitelistResp = await harness.apiJson<{
      ok: boolean;
      tag: string;
      revision: string;
      entryCount: number;
    }>("/api/dictionary/whitelist", {
      method: "POST",
      jsonBody: { tag: customTag, category: "General", translation: "测试自定义发光词" },
    });
    expect(whitelistResp.ok).toBe(true);
    expect(whitelistResp.tag).toBe(customTag);
    expect(whitelistResp.entryCount).toBeGreaterThanOrEqual(1);

    const customTagsResp = await harness.apiJson<{
      revision: string;
      entries: Array<{ canonical: string; category: string; translation: string }>;
    }>("/api/dictionary/custom-tags");
    const persisted = customTagsResp.entries.find((e) => e.canonical === customTag);
    expect(persisted).toBeTruthy();
    expect(persisted?.category).toBe("General");
    expect(persisted?.translation).toBe("测试自定义发光词");

    // Reload page and confirm live custom dictionary overlay finds it with translation in UI
    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByText("配词与词典").click();
    const dictSearch = authedPage.getByPlaceholder("输入英文词、多词组合、@画师、别名或中文释义…");
    await dictSearch.fill(customTag);
    const hitBtn = authedPage.getByRole("button", { name: /e2e custom luminescence tag/i });
    await expect(hitBtn).toBeVisible({ timeout: 10_000 });
    await expect(hitBtn).toContainText("测试自定义发光词");
  });
});
