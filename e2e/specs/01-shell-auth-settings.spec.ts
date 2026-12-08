import { expect, test } from "../src/fixtures.ts";

test.describe("01 Shell, Cookie Auth, Preferences & Settings", () => {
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

  test("navigates Studio/Hub spaces, toggles sidebar and NSFW shield, and persists preferences", async ({
    authedPage,
  }) => {
    const hubTab = authedPage.getByRole("tab", { name: "Hub" });
    await hubTab.click();

    await expect(authedPage.getByRole("button", { name: "素材与视觉" })).toBeVisible();
    await expect(authedPage.getByRole("button", { name: "运行历史" })).toBeVisible();
    await expect(authedPage.getByRole("button", { name: "LoRA 工坊" })).toBeVisible();
    await expect(authedPage.getByRole("button", { name: "云端算力" })).toBeVisible();

    await authedPage.getByRole("button", { name: "运行历史" }).click();
    await expect(authedPage.getByPlaceholder("搜索标题、工作流、实例或提示词")).toBeVisible();

    await authedPage.getByRole("button", { name: "切换侧栏" }).click();
    await expect(authedPage.getByRole("button", { name: "云端算力" })).toBeHidden();
    await authedPage.getByRole("button", { name: "切换侧栏" }).click();
    await expect(authedPage.getByRole("button", { name: "云端算力" })).toBeVisible();

    const nsfwToggle = authedPage.getByRole("switch", { name: "显示 NSFW 内容" }).or(
      authedPage.getByRole("button", { name: "显示 NSFW 内容" }),
    );
    await nsfwToggle.click();

    await authedPage.getByRole("button", { name: "设置" }).click();
    const dialog = authedPage.getByRole("dialog");
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: "冷色岩灰" }).click();
    await dialog.getByRole("button", { name: "靛紫" }).click();
    await dialog.getByRole("button", { name: "界面语言" }).click();
    await dialog.getByRole("button", { name: "English" }).click();
    await expect(dialog.getByRole("heading", { name: "Language" })).toBeVisible();

    await dialog.getByRole("button", { name: "简体中文" }).click();
    await expect(dialog.getByRole("heading", { name: "界面语言" })).toBeVisible();

    await authedPage.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await authedPage.getByRole("button", { name: "设置" }).click();
    await expect(authedPage.getByRole("button", { name: "冷色岩灰" })).toHaveAttribute("aria-pressed", "true");
    await expect(authedPage.getByRole("button", { name: "靛紫" })).toHaveAttribute("aria-pressed", "true");
  });

  test("saves LLM settings in ephemeral secrets, tests loopback OpenAI endpoint, and reloads dictionary whitelist", async ({
    harness,
    authedPage,
  }) => {
    harness.mockExternal.expectedLlmApiKey = "e2e-secret-llm-key";

    await authedPage.getByText("配词与词典").click();
    await authedPage.getByText("OpenAI 兼容接口设置").click();

    const llmUrlInput = authedPage.getByPlaceholder("Base URL (https://.../v1)");
    await llmUrlInput.fill(`${harness.mockExternal.baseUrl}/v1`);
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

    const customTag = "e2e_custom_luminescence_tag";
    const whitelistResp = await harness.apiJson<{
      ok: boolean;
      added: { entries: Array<{ canonical: string }>; revision: string };
      tag: string;
    }>("/api/dictionary/whitelist", {
      method: "POST",
      jsonBody: { tag: customTag, category: "General", translation: "测试自定义发光词" },
    });
    expect(whitelistResp.ok).toBe(true);
    expect(whitelistResp.added.entries.some((e) => e.canonical === customTag)).toBe(true);

    const dictSearch = authedPage.getByPlaceholder("输入英文词、多词组合、@画师、别名或中文释义…");
    await dictSearch.fill(customTag);
    await expect(authedPage.getByRole("button", { name: /e2e custom luminescence tag/i })).toBeVisible();
  });
});
