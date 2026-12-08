import { expect, test } from "../src/fixtures.ts";

test.describe("03 Hub Vision, Subject Mask, Oklab, CV, NSFW Queue & Crash Handling", () => {
  test("imports deduplicated assets, runs local PixAI/U2Net/Oklab/CV, enforces NSFW guard, tests worker crash & cloud fallback", async ({
    harness,
    authedPage,
  }) => {
    await authedPage.getByRole("tab", { name: "Hub" }).click();
    await expect(authedPage.getByRole("button", { name: "素材与视觉" })).toBeVisible();

    const safeImg = await harness.createTempPngFile("vision_safe.png", { rgba: [70, 150, 230, 255] });
    const nsfwImg = await harness.createTempPngFile("vision_nsfw.png", { rgba: [230, 60, 100, 255], nsfw: true });
    const thirdImg = await harness.createTempPngFile("vision_cloud_crash.png", { rgba: [110, 210, 140, 255] });

    // Upload safe PNG via VisionView "选择图片" file chooser
    const main = authedPage.getByRole("main");
    const [safeChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await safeChooser.setFiles(safeImg.filePath);
    await expect(main.getByRole("button", { name: "分析图像" })).toBeVisible({ timeout: 10_000 });

    // Re-importing the exact same image via /api/assets/import deduplicates on SHA-256
    const dupImportResp = await harness.api("/api/assets/import", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(safeImg.bytes),
    });
    expect(dupImportResp.status).toBe(200);
    const dupAsset = (await dupImportResp.json()) as { sha256: string };
    expect(dupAsset.sha256).toBe(safeImg.sha256);

    const workspaceAssets = await harness.apiJson<Array<{ sha256: string }>>("/api/assets?visionOnly=true");
    expect(workspaceAssets.filter((a) => a.sha256 === safeImg.sha256)).toHaveLength(1);

    // Force Local Inference in VisionInspector & run Analyze Image
    const computeSelect = main.getByRole("combobox").last();
    await computeSelect.click();
    await authedPage.getByRole("option", { name: "强制本机推理" }).click();
    await main.getByRole("button", { name: "分析图像" }).click();

    await expect(main.getByText("1girl")).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(/主体占比/)).toBeVisible();
    await expect(main.getByRole("button", { name: "主体抠图" })).toBeEnabled();
    await main.getByRole("button", { name: "主体抠图" }).click();
    await main.getByRole("button", { name: "蒙版叠加" }).click();

    // Extract Character Colors via CV worker
    await main.getByRole("button", { name: "提取特征色" }).click();
    await expect(main.getByText("#3366cc")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("#ff99aa")).toBeVisible();

    // Upload NSFW asset via "选择图片" and run deduped NSFW scan queue
    const [nsfwChooser] = await Promise.all([
      authedPage.waitForEvent("filechooser"),
      main.getByRole("button", { name: "选择图片" }).click(),
    ]);
    await nsfwChooser.setFiles(nsfwImg.filePath);
    await expect(main.getByAltText(nsfwImg.sha256)).toBeVisible({ timeout: 10_000 });

    const scanJob = await harness.apiJson<{ id: string; status: string }>("/api/vision/nsfw-scan", {
      jsonBody: {
        sha256s: [nsfwImg.sha256, nsfwImg.sha256, safeImg.sha256, nsfwImg.sha256],
      },
    });
    expect(scanJob.id).toBeTruthy();

    let settledScan: { status: string; progress?: { total?: number; current?: number } } | undefined;
    await expect
      .poll(
        async () => {
          settledScan = await harness.apiJson<{
            status: string;
            progress?: { total?: number; current?: number };
          }>(`/api/jobs/${scanJob.id}`);
          return settledScan.status;
        },
        { timeout: 15_000 },
      )
      .toBe("succeeded");
    expect(settledScan?.progress?.total).toBe(2);

    const checkResp = await harness.apiJson<{
      results: Record<string, { isNsfw: boolean; level: string } | null>;
    }>("/api/vision/nsfw/check", {
      jsonBody: { shas: [nsfwImg.sha256, safeImg.sha256] },
    });
    expect(checkResp.results[nsfwImg.sha256]?.isNsfw).toBe(true);
    expect(checkResp.results[safeImg.sha256]?.isNsfw).toBe(false);

    // Select NSFW asset -> verify SafeImage blurs it until header toggle reveals NSFW
    await authedPage.getByAltText(nsfwImg.sha256).locator("..").click();
    await expect(authedPage.getByText("此图片可能包含敏感内容").first()).toBeVisible({ timeout: 10_000 });
    await authedPage.getByRole("button", { name: "显示 NSFW 内容" }).click();
    await expect(authedPage.getByText("此图片可能包含敏感内容")).toHaveCount(0);

    // Import third asset + test Vision worker crash propagation (must fail job with stderr, NOT fake succeeded)
    const thirdImp = await harness.api("/api/assets/import", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: new Uint8Array(thirdImg.bytes),
    });
    expect(thirdImp.status).toBe(200);
    await harness.apiJson("/api/vision/workspace", { jsonBody: { sha256: thirdImg.sha256 } });

    await harness.updateSimState({
      crashVisionAlways: true,
      crashVisionStderr: "simulated onnxruntime fatal crash",
    });

    const crashJob = await harness.apiJson<{ id: string }>("/api/vision/nsfw-scan", {
      jsonBody: { sha256s: [thirdImg.sha256] },
    });
    let crashStatus: { status: string; error?: string | null } | undefined;
    await expect
      .poll(
        async () => {
          crashStatus = await harness.apiJson<{ status: string; error?: string | null }>(`/api/jobs/${crashJob.id}`);
          return crashStatus.status;
        },
        { timeout: 15_000 },
      )
      .toBe("failed");

    const crashLogs = await harness.apiJson<Array<{ message: string }>>(`/api/jobs/${crashJob.id}/logs`);
    const combinedCrashText = `${crashStatus?.error ?? ""}\n${crashLogs.map((l) => l.message).join("\n")}`;
    expect(combinedCrashText).toContain("simulated onnxruntime fatal crash");

    // Reset crash mode and exercise Cloud Vision Batch via Colab session
    await harness.updateSimState({
      crashVisionAlways: false,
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
    const cloudAnalyze = await harness.apiJson<{
      sha256: string;
      tags: Array<{ tag: string }>;
      palettes: Array<{ isSubject: boolean }>;
      usedCloud: boolean;
    }>("/api/vision/analyze", {
      jsonBody: {
        sha256: thirdImg.sha256,
        preferCloud: true,
        palette: true,
        useSubjectMask: true,
      },
    });
    expect(cloudAnalyze.usedCloud).toBe(true);
    expect(cloudAnalyze.tags.length).toBeGreaterThan(0);
    expect(cloudAnalyze.palettes.some((p) => p.isSubject)).toBe(true);
    const updatedAssets = await harness.apiJson<Array<{ sha256: string; maskUrl?: string | null }>>(
      "/api/assets?visionOnly=true",
    );
    expect(updatedAssets.find((a) => a.sha256 === thirdImg.sha256)?.maskUrl).toBeTruthy();
  });
});
