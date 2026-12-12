import * as fs from "node:fs";
import { expect, test } from "../src/fixtures.ts";

test.describe("05 Hub Compute, Local Full Lifecycle, OAuth/Faults, Tunnel/Sync/Share & Cancellation", () => {
  test("exercises Compute target toggle, Local start/badges/sync/generate/UI-stop, SSH key gen, OAuth error/switch, Colab 503/DrivePrompt/429/usageError/reconnect/share/release", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 400/i);
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "算力与实例" }).click();
    const main = authedPage.getByRole("main");

    // 1. Compute target segmented control (inside Preferences & Utilities disclosure) & Refresh button
    const utilDisclosure = main.getByRole("button", { name: /偏好设置与辅助工具/ });
    await utilDisclosure.click();
    await main.getByRole("button", { name: "优先本机" }).click();
    await expect(main.getByRole("button", { name: "优先本机" })).toHaveAttribute("aria-pressed", "true");
    await main.getByRole("button", { name: "优先云端" }).click();
    await expect(main.getByRole("button", { name: "优先云端" })).toHaveAttribute("aria-pressed", "true");
    await main.getByRole("button", { name: "刷新状态" }).click();

    // 2. Local ComfyUI full lifecycle via REAL UI: start -> real Checkpoint/LoRA badges -> sync -> generate -> UI stop
    await main.getByRole("button", { name: "启动本机" }).click();
    await expect(main.getByText("Local ComfyUI")).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText("在线").first()).toBeVisible();
    await expect(main.getByText("Checkpoint 3")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("LoRA 3")).toBeVisible({ timeout: 10_000 });

    await main.getByRole("button", { name: "同步本地节点与工作流" }).click();
    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "localSync")?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("succeeded");
    const dismissTray = async () => {
      const btn = authedPage.getByRole("button", { name: "收起终端" });
      await expect(btn).toBeVisible({ timeout: 10_000 });
      await btn.click();
      await expect(btn).toBeHidden({ timeout: 5_000 });
    };
    await dismissTray();

    // Exercise real generation in Studio against Local ComfyUI (fake_local_comfy.py)
    await authedPage.getByRole("tab", { name: "Studio" }).click();
    await expect(authedPage.getByRole("button", { name: "环境与模型" })).toContainText("Local ComfyUI", {
      timeout: 15_000,
    });
    await authedPage.getByRole("button", { name: "生成图像" }).click();
    await expect
      .poll(
        async () => {
          const runs = await harness.apiJson<Array<{ state: string; instanceKind?: string }>>("/api/runs");
          return runs[0]?.state;
        },
        { timeout: 15_000 },
      )
      .toMatch(/completed|succeeded/);

    // Return to Compute and click NEW "停止本机" button (ZERO API bypass)
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "算力与实例" }).click();
    const stopLocalBtn = main.getByRole("button", { name: "停止本机" });
    await expect(stopLocalBtn).toBeVisible({ timeout: 10_000 });
    await stopLocalBtn.click();
    await expect(authedPage.getByText("已停止本机实例")).toBeVisible({ timeout: 10_000 });
    await expect(stopLocalBtn).toBeHidden({ timeout: 10_000 });

    // 3. SSH Key missing -> generate via REAL UI "生成密钥" button in setup banner
    if (fs.existsSync(harness.sshKeyPath)) {
      fs.unlinkSync(harness.sshKeyPath);
    }
    await main.getByRole("button", { name: "刷新状态" }).click();
    const genKeyBtn = main.getByRole("button", { name: "生成密钥" });
    await expect(genKeyBtn).toBeVisible({ timeout: 10_000 });
    await genKeyBtn.click();
    await expect(authedPage.getByText("已生成 Ed25519 SSH 密钥")).toBeVisible({ timeout: 10_000 });
    await expect(genKeyBtn).toBeHidden({ timeout: 10_000 });
    expect(fs.existsSync(harness.sshKeyPath)).toBe(true);

    // 4. Google OAuth: invalid code rejection -> Copy Link -> Cancel -> valid login -> Switch Account -> re-login
    await harness.updateSimState({ authenticated: false, account: null, invalidOauthCode: "bad-oauth-code" });
    await main.getByRole("button", { name: "刷新状态" }).click();
    await expect(main.getByText("未授权 Colab")).toBeVisible({ timeout: 10_000 });
    await main.getByRole("button", { name: "登录" }).first().click();

    const authDialog = authedPage.getByRole("dialog");
    await expect(authDialog.getByText("连接 Google Colab 账号")).toBeVisible();
    await authDialog.getByRole("button", { name: "复制链接" }).click();
    await expect(authedPage.getByText("授权链接已复制")).toBeVisible({ timeout: 5_000 });

    await authDialog.locator("input").last().fill("bad-oauth-code");
    await authDialog.getByRole("button", { name: "提交授权码" }).click();
    await expect(authedPage.locator('[role="alert"]').filter({ hasText: /Invalid OAuth/i })).toBeVisible({
      timeout: 10_000,
    });
    await expect(authDialog).toBeVisible();
    await authDialog.getByRole("button", { name: "取消" }).click();
    await expect(authDialog).toBeHidden({ timeout: 5_000 });

    await main.getByRole("button", { name: "登录" }).first().click();
    await expect(authDialog).toBeVisible();
    await expect(authDialog.getByRole("button", { name: "复制链接" })).toBeEnabled({ timeout: 10_000 });
    await authDialog.locator("input").last().fill("e2e-mock-oauth-code");
    await authDialog.getByRole("button", { name: "提交授权码" }).click();
    await expect(authDialog).toBeHidden({ timeout: 10_000 });
    await expect(main.getByText(/Colab 已授权/)).toBeVisible({ timeout: 10_000 });

    // Switch Account (logout confirm via quota pill) -> re-login
    await main.getByRole("button", { name: /Colab 已授权/ }).click();
    const logoutConfirm = authedPage.getByRole("dialog");
    await expect(logoutConfirm.getByText("确认切换 Google 账号？")).toBeVisible();
    await logoutConfirm.getByRole("button", { name: "确认切换" }).click();
    await expect(authDialog.getByText("连接 Google Colab 账号")).toBeVisible({ timeout: 10_000 });
    await authDialog.locator("input").last().fill("e2e-mock-oauth-code-2");
    await authDialog.getByRole("button", { name: "提交授权码" }).click();
    await expect(authDialog).toBeHidden({ timeout: 10_000 });
    await expect(main.getByText(/Colab 已授权/)).toBeVisible({ timeout: 10_000 });

    // 5. Usage error banner check, then clear usageError
    await harness.updateSimState({ invalidOauthCode: null, usageError: "Simulated Colab quota API timeout" });
    await main.getByRole("button", { name: "刷新状态" }).click();
    await expect(main.getByText("Simulated Colab quota API timeout")).toBeVisible({ timeout: 10_000 });
    await harness.updateSimState({ usageError: null });
    await main.getByRole("button", { name: "刷新状态" }).click();
    await expect(main.getByText("Simulated Colab quota API timeout")).toBeHidden({ timeout: 10_000 });

    // 6. Colab Create Dialog: GPU Select, Stage Profile tiers, Session Name, Up with 503 + Drive prompt + SSH 429 recovery
    await harness.updateSimState({
      authenticated: true,
      sessions: [],
      driveMounted: false,
      createFail503Count: 2,
      mountPromptOnce: true,
      mountPromptReplies: [],
      fail429Once: true,
      clearedSshCount: 0,
      tunnelInvocations: [],
    });

    await main.getByRole("button", { name: "新建 Colab 实例" }).first().click();
    const createDialog = authedPage.getByRole("dialog");
    await expect(createDialog.getByText("新建 Colab GPU 实例")).toBeVisible();

    const gpuSelect = createDialog.getByRole("combobox").first();
    await gpuSelect.click();
    await authedPage.getByRole("option", { name: /NVIDIA L4/ }).click();

    const stageSelect = createDialog.getByRole("combobox", { name: "启动模型预热" });
    await stageSelect.click();
    const sizeEls = authedPage.locator(".stage-profile__opt-size");
    await expect(sizeEls).toHaveCount(4);
    await expect(sizeEls.nth(3)).toHaveText("0 项");
    const rightEdges = await sizeEls.evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect().right),
    );
    expect(Math.max(...rightEdges) - Math.min(...rightEdges)).toBeLessThanOrEqual(1.5);
    await authedPage.getByRole("option", { name: /NoobAI 预设/ }).click();
    await stageSelect.click();
    await authedPage.getByRole("option", { name: /WAI 主力/ }).click();

    // Verify Required Core inspection disclosure + Optional tiered model groups
    await createDialog.getByRole("button", { name: "查看明细" }).click();
    await expect(createDialog.getByText("WAI Illustrious v1.70")).toBeVisible();
    await createDialog.getByRole("button", { name: "收起明细" }).click();

    await createDialog.getByRole("button", { name: /选择可选模型/ }).click();
    await expect(createDialog.getByText(/画风与增强 LoRA/)).toBeVisible();
    await expect(createDialog.getByText(/角色 LoRA/)).toBeVisible();
    const extraCkpt = createDialog.getByRole("checkbox", { name: /NoobAI-XL V-Pred 1\.0/ });
    await extraCkpt.click();
    await expect(extraCkpt).toHaveAttribute("aria-checked", "true");
    await expect(createDialog.getByText("已选 1 项")).toBeVisible();
    const driveLorasSwitch = createDialog.getByRole("switch", { name: "自动预热 Drive 已部署 LoRA / LoCon" });
    await expect(driveLorasSwitch).toHaveAttribute("aria-checked", "true");
    await driveLorasSwitch.click();
    await expect(driveLorasSwitch).toHaveAttribute("aria-checked", "false");
    await driveLorasSwitch.click();
    await expect(driveLorasSwitch).toHaveAttribute("aria-checked", "true");

    const sessionInput = createDialog.getByPlaceholder("comfy-l4");
    await sessionInput.fill("comfy-l4");

    await createDialog.getByRole("button", { name: "启动并连接" }).click();
    await expect(authedPage.getByRole("region", { name: "任务终端" })).toBeVisible({ timeout: 15_000 });
    const continueAuthBtn = authedPage.getByRole("button", { name: "我已完成授权，继续" });
    await expect(continueAuthBtn).toBeVisible({ timeout: 20_000 });
    await continueAuthBtn.click();

    await expect(main.getByText("comfy-l4").first()).toBeVisible({ timeout: 25_000 });
    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "colabUp")?.status;
        },
        { timeout: 20_000 },
      )
      .toBe("succeeded");

    const simAfterUp = await harness.readSimState();
    expect(simAfterUp.createFail503Count).toBe(0);
    expect(simAfterUp.driveMounted).toBe(true);
    expect(simAfterUp.mountPromptReplies.length).toBeGreaterThanOrEqual(1);
    expect(simAfterUp.clearedSshCount).toBeGreaterThanOrEqual(1);
    expect(simAfterUp.tunnelInvocations.length).toBeGreaterThanOrEqual(1);

    await dismissTray();

    // 7. Reconnect Tunnel UI button, Hot-Sync, Fetch Models, Share Link + Copy, Release Session
    await main.getByRole("button", { name: "重连隧道" }).click();
    await expect(authedPage.getByText(/隧道已连接|隧道已建立/).first()).toBeVisible({ timeout: 15_000 });

    await main.getByRole("button", { name: "同步推理节点" }).click();
    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "colabSync")?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("succeeded");
    await dismissTray();

    const utilBtn = main.getByRole("button", { name: /偏好设置与辅助工具/ });
    if ((await utilBtn.getAttribute("aria-expanded")) !== "true") {
      await utilBtn.click();
    }
    await main.getByRole("button", { name: "拉取底模" }).click();
    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "colabFetchModels")?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("succeeded");
    await dismissTray();

    await main.getByRole("button", { name: "分享链接" }).click();
    await expect(main.getByText("https://e2e-mock-comfy.trycloudflare.com")).toBeVisible({ timeout: 15_000 });
    await main.getByRole("button", { name: "复制", exact: true }).click();
    await expect(authedPage.getByText("链接已复制")).toBeVisible({ timeout: 5_000 });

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
    await authedPage.getByRole("button", { name: "算力与实例" }).click();
    const main = authedPage.getByRole("main");

    await main.getByRole("button", { name: "新建 Colab 实例" }).first().click();
    await authedPage.getByRole("dialog").getByRole("button", { name: "启动并连接" }).click();

    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await expect(tray).toBeVisible({ timeout: 10_000 });

    const stopBtn = tray.getByRole("button", { name: "停止", exact: true });
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await stopBtn.click();
    await authedPage.getByRole("button", { name: "确认停止" }).click();

    await expect
      .poll(
        async () => {
          const jobs = await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5");
          return jobs.find((j) => j.kind === "colabUp")?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("cancelled");

    await expect(authedPage.getByText("已取消").first()).toBeVisible({ timeout: 10_000 });
    await expect(authedPage.getByText(/rpc error|Colab command cancelled/i)).toHaveCount(0);
  });
});
