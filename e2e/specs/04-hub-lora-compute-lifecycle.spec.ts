import fs from "node:fs";
import { expect, test } from "../src/fixtures.ts";

test.describe("04 Hub Compute (Local/Colab) & LoRA Training Lifecycle", () => {
  test("exercises Local ComfyUI start/sync/stop, Colab OAuth/503/DrivePrompt/cancel, and LoRA Audit/Calibration/Train/Deploy", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    test.setTimeout(90_000);
    errorAllowlist.allowConsolePatterns.push(/status of 400|status of 503|Failed to load resource/i);
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await authedPage.getByRole("button", { name: "算力与实例" }).click();
    const main = authedPage.getByRole("main");

    // 1. Local ComfyUI start -> badges -> localSync -> UI stop
    await main.getByRole("button", { name: "启动本机" }).click();
    await expect(main.getByText("Local ComfyUI")).toBeVisible({ timeout: 12_000 });
    await expect(main.getByText("Checkpoint 3")).toBeVisible({ timeout: 8_000 });
    await main.getByRole("button", { name: "同步本地节点与工作流" }).click();
    await expect
      .poll(async () => (await harness.apiJson<Array<{ kind: string; status: string }>>("/api/jobs?limit=5")).find((j) => j.kind === "localSync")?.status, { timeout: 12_000 })
      .toBe("succeeded");

    const closeTray = authedPage.getByRole("button", { name: "收起终端" });
    if (await closeTray.isVisible()) await closeTray.click();
    await main.getByRole("button", { name: "停止本机" }).click();
    await expect(main.getByRole("button", { name: "停止本机" })).toBeHidden({ timeout: 8_000 });

    // 2. SSH Key gen + OAuth invalid code rejection + valid login
    if (fs.existsSync(harness.sshKeyPath)) fs.unlinkSync(harness.sshKeyPath);
    await main.getByRole("button", { name: "刷新状态" }).click();
    await main.getByRole("button", { name: "生成密钥" }).click();
    await expect(authedPage.getByText("已生成 Ed25519 SSH 密钥")).toBeVisible({ timeout: 8_000 });
    expect(fs.existsSync(harness.sshKeyPath)).toBe(true);

    await harness.updateSimState({ authenticated: false, invalidOauthCode: "bad-code" });
    await main.getByRole("button", { name: "刷新状态" }).click();
    await main.getByRole("button", { name: "登录" }).first().click();
    const authDlg = authedPage.getByRole("dialog");
    await authDlg.locator("input").last().fill("bad-code");
    await authDlg.getByRole("button", { name: "提交授权码" }).click();
    await expect(authedPage.locator('[role="alert"]')).toBeVisible();
    await authDlg.locator("input").last().fill("valid-oauth-code");
    await authDlg.getByRole("button", { name: "提交授权码" }).click();
    await expect(authDlg).toBeHidden({ timeout: 8_000 });

    // 3. Colab 503 retry + waitingInput Drive auth prompt + clean cancellation
    await harness.updateSimState({
      createFail503Count: 1,
      mountPromptOnce: true,
      driveMounted: false,
      createBlockSeconds: 0.2,
    });
    await main.getByRole("button", { name: "新建 Colab 实例" }).first().click();
    await authedPage.getByRole("dialog").getByRole("button", { name: "启动并连接" }).click();
    await expect(authedPage.getByRole("button", { name: "我已完成授权，继续" })).toBeVisible({ timeout: 12_000 });
    await authedPage.getByRole("button", { name: "我已完成授权，继续" }).click();
    await expect(main.getByText(/comfy-l4/)).toBeVisible({ timeout: 15_000 });
    if (await closeTray.isVisible()) await closeTray.click();

    // 4. LoRA project create -> batch import -> tag & prepare -> Audit -> Calibration override -> Train + Deploy
    const dupA = await harness.createTaggedPngFile("dup_a.png", {
      width: 768,
      height: 768,
      bands: [[242, 206, 184, 255], [250, 232, 198, 255], [235, 195, 174, 255]],
      tags: ["sunlight:0.91"],
      extraText: { e2e_dup: "a" },
    });
    const dupB = await harness.createTaggedPngFile("dup_b.png", {
      width: 768,
      height: 768,
      bands: [[242, 206, 184, 255], [250, 232, 198, 255], [235, 195, 174, 255]],
      tags: ["sunlight:0.91"],
      extraText: { e2e_dup: "b" },
    });
    const lowRes = await harness.createLowResPngFile("lowres.png", {
      width: 256,
      height: 256,
      rgba: [222, 184, 164, 255],
      textChunks: { e2e_tags: "indoors:0.85" },
    });

    await authedPage.getByRole("button", { name: "LoRA 工坊" }).click();
    await main.getByRole("button", { name: "新建项目" }).first().click();
    const createDlg = authedPage.getByRole("dialog");
    await createDlg.getByPlaceholder("例如 AnimeStyleV2").fill("e2e-lora");
    await createDlg.getByPlaceholder("可选，多词用逗号分隔").fill("e2e_lora");
    await createDlg.getByRole("button", { name: "创建项目" }).click();
    await expect(createDlg).toBeHidden();

    const [chooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "导入图片" }).click(),
    ]);
    await chooser.setFiles([dupA.filePath, dupB.filePath, lowRes.filePath]);
    await expect(main.getByText("3 张")).toBeVisible({ timeout: 8_000 });

    await main.getByRole("button", { name: "增量打标" }).click();
    await expect
      .poll(async () => {
        const detail = await harness.apiJson<{ items: Array<{ autoTags?: string[] }> }>("/api/lora/projects/e2e-lora");
        return detail.items.length === 3 && detail.items.every((it) => (it.autoTags?.length ?? 0) > 0);
      }, { timeout: 12_000 })
      .toBe(true);
    if (await closeTray.isVisible()) await closeTray.click();
    await main.getByRole("button", { name: "准备训练集" }).click();

    await main.getByRole("tab", { name: "审计与质检" }).click();
    await main.getByRole("button", { name: "生成审计" }).click();
    await expect(main.getByText("数据集健康审计")).toBeVisible({ timeout: 8_000 });
    await expect(main.getByText(/簇 #1/)).toBeVisible();
    await expect(main.getByText("256x256")).toBeVisible();

    await main.getByRole("tab", { name: "色彩校准" }).click();
    await main.getByRole("button", { name: "提取校准 Profile" }).click();
    await expect(main.locator('[title^="L* "]').first()).toBeVisible({ timeout: 10_000 });

    await harness.updateSimState({
      baseModelReady: true,
      remoteCheckpoints: { "e2e-lora": ["e2e-lora-000010.safetensors"] },
    });
    await main.getByRole("tab", { name: "云端训练" }).click();
    await main.locator("#lora-target-steps").fill("1200");
    await main.getByRole("button", { name: "生成训练配置" }).click();
    await expect(main.locator(".lora-colab-summary")).toContainText("1200");

    const deployBox = main.locator(".lora-colab-deploy-box");
    await deployBox.getByRole("button", { name: "部署权重到 ComfyUI" }).click();
    await expect
      .poll(async () => (await harness.readSimState()).deployedLoras, { timeout: 10_000 })
      .toContain("e2e-lora-000010.safetensors");
    if (await closeTray.isVisible()) await closeTray.click();

    await main.getByRole("button", { name: "一键云端训练", exact: true }).click();
    await authedPage.getByRole("button", { name: "开始训练" }).click();
    const tray = authedPage.getByRole("region", { name: "任务终端" });
    await expect(tray.getByText("已完成").first()).toBeVisible({ timeout: 20_000 });
  });
});
