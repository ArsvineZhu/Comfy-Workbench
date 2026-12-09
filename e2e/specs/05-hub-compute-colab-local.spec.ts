import { expect, test } from "../src/fixtures.ts";

test.describe("05 Hub Compute, Local Fallback, OAuth, 503/DrivePrompt/429 Recovery & Cancellation", () => {
  test("manages Local ComfyUI, Google OAuth, Colab 503 retry, interactive Drive mount prompt, SSH 429 recovery, sync, fetch, share, and stop", async ({
    harness,
    authedPage,
  }) => {
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "云端算力" }).click();
    const main = authedPage.getByRole("main");

    // 1. Local ComfyUI fallback: start fake_local_comfy.py and stop cleanly
    await main.getByRole("button", { name: /本机 ComfyUI 备用节点/ }).click();
    await main.getByRole("button", { name: "启动本机" }).click();
    await expect(main.getByText("Local ComfyUI")).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText("在线").first()).toBeVisible();

    const stopLocalResp = await harness.apiJson<{ ok: boolean }>("/api/compute/local/stop", { method: "POST" });
    expect(stopLocalResp.ok).toBe(true);

    // 2. Google OAuth login flow via GoogleAuthDialog
    await harness.updateSimState({ authenticated: false, account: null });
    await main.getByRole("button", { name: "刷新状态" }).click();
    await expect(main.getByText("未登录")).toBeVisible({ timeout: 10_000 });
    await main.getByRole("button", { name: "登录" }).click();

    const authDialog = authedPage.getByRole("dialog");
    await expect(authDialog.getByText("连接 Google Colab 账号")).toBeVisible();
    const authCodeInput = authDialog.locator("input").last();
    await authCodeInput.fill("e2e-mock-oauth-code");
    await authDialog.getByRole("button", { name: "提交授权码" }).click();
    await expect(authDialog).toBeHidden({ timeout: 10_000 });
    await expect(main.getByText("已授权")).toBeVisible({ timeout: 10_000 });

    // 3. Colab up with 503 GPU retry (x2) + interactive Drive mount prompt + SSH 429 stale slot recovery
    await harness.updateSimState({
      authenticated: true,
      sessions: [],
      driveMounted: false,
      createFail503Count: 2,
      mountPromptOnce: true,
      mountPromptReplies: [],
      fail429Once: true,
      clearedSshCount: 0,
    });

    await main.getByRole("button", { name: "启动或部署云端" }).click();

    // `handleStartJob` opens TerminalTray automatically; wait for it instead of racing the footer toggle
    await expect(authedPage.getByRole("region", { name: "任务终端" })).toBeVisible({ timeout: 15_000 });
    const continueAuthBtn = authedPage.getByRole("button", { name: "我已完成授权，继续" });
    await expect(continueAuthBtn).toBeVisible({ timeout: 20_000 });
    await continueAuthBtn.click();

    // Wait for Colab session creation + tunnel online
    await expect(main.getByText("comfy-l4").first()).toBeVisible({ timeout: 25_000 });
    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
        return jobs.find((j) => j.kind === "colabUp")?.status;
      }, { timeout: 20_000 })
      .toBe("succeeded");

    const simAfterUp = await harness.readSimState();
    expect(simAfterUp.createFail503Count).toBe(0);
    expect(simAfterUp.driveMounted).toBe(true);
    expect(simAfterUp.mountPromptReplies.length).toBeGreaterThanOrEqual(1);
    expect(simAfterUp.clearedSshCount).toBeGreaterThanOrEqual(1);

    // Close TerminalTray if covering controls
    const minTrayBtn = authedPage.getByRole("button", { name: "收起终端" });
    if (await minTrayBtn.isVisible()) {
      await minTrayBtn.click();
    }

    // 4. Hot-sync bundled Prompt-IDE & workflows, Fetch models, Share URL, Release session
    await main.getByRole("button", { name: "同步推理节点" }).click();
    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
        return jobs.find((j) => j.kind === "colabSync")?.status;
      }, { timeout: 15_000 })
      .toBe("succeeded");

    await main.getByRole("button", { name: "拉取底模" }).click();
    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
        return jobs.find((j) => j.kind === "colabFetchModels")?.status;
      }, { timeout: 15_000 })
      .toBe("succeeded");

    await main.getByRole("button", { name: "分享链接" }).click();
    await expect(main.getByText("https://e2e-mock-comfy.trycloudflare.com")).toBeVisible({ timeout: 15_000 });

    await main.getByRole("button", { name: "释放会话" }).click();
    await authedPage.getByRole("button", { name: "确认释放" }).click();
    await expect.poll(async () => (await harness.readSimState()).sessions.length, { timeout: 10_000 }).toBe(0);
  });

  test("cancels Colab up cleanly without showing false RPC error banner in TerminalTray", async ({
    harness,
    authedPage,
  }) => {
    await harness.updateSimState({
      authenticated: true,
      sessions: [],
      driveMounted: true,
      createBlockSeconds: 10,
      createFail503Count: 0,
      mountPromptOnce: false,
      fail429Once: false,
    });

    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "云端算力" }).click();
    const main = authedPage.getByRole("main");

    await main.getByRole("button", { name: "启动或部署云端" }).click();

    // `handleStartJob` opens TerminalTray automatically; wait for the tray region without racing the footer toggle
    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await expect(tray).toBeVisible({ timeout: 10_000 });

    const stopBtn = tray.getByRole("button", { name: "停止", exact: true });
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await stopBtn.click();
    await authedPage.getByRole("button", { name: "确认停止" }).click();

    await expect
      .poll(async () => {
        const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
        return jobs.find((j) => j.kind === "colabUp")?.status;
      }, { timeout: 15_000 })
      .toBe("cancelled");

    await expect(authedPage.getByText("已取消").first()).toBeVisible({ timeout: 10_000 });
    await expect(authedPage.getByText(/rpc error|Colab command cancelled/i)).toHaveCount(0);
  });
});
