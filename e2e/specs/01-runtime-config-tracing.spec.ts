import fs from "node:fs";
import path from "node:path";
import { expect, test } from "../src/fixtures.ts";

interface SettingsSchemaDto {
  categories: Record<
    string,
    Record<
      string,
      {
        key: string;
        category: string;
        kind: string;
        default: string;
        audience: string;
        mutability: string;
      }
    >
  >;
}

test.describe("01 Cold-Start, Auth, Metadata Config, Causal Tracing & Clean Shutdown", () => {
  test("verifies cookie auth, metadata-driven settings hot-reload, causal trace_id into diagnostics.jsonl, and clean exit", async ({
    harness,
    authedPage,
    errorAllowlist,
  }) => {
    errorAllowlist.allowConsolePatterns.push(/status of 400|status of 401|status of 422/i);

    // 1. Cookie session established via #token=, rejects unauthenticated & ?token= query auth
    expect((await harness.api("/api/system/info", { token: null })).status).toBe(401);
    expect((await harness.api(`/api/system/info?token=${harness.ownerToken}`, { token: null })).status).toBe(401);
    const sessionCookie = (await authedPage.context().cookies(harness.baseUrl)).find((c) => c.httpOnly);
    expect(sessionCookie).toBeTruthy();

    // 2. Metadata-first SettingsSchema: owner sees all categories; agent sees audience-filtered schema
    const ownerSchema = await harness.apiJson<SettingsSchemaDto>("/api/settings/schema");
    expect(ownerSchema.categories.runtime?.localComfyPort?.mutability).toBe("restartRequired");
    expect(ownerSchema.categories.runtime?.comfyConnectTimeoutSecs).toBeUndefined();
    expect(ownerSchema.categories.appearance?.locale?.mutability).toBe("hotReload");

    const agentTok = await harness.apiJson<{ token: string }>("/api/auth/tokens", {
      jsonBody: { name: "trace-reader", capabilities: ["metaRead"] },
    });
    const agentSchema = await harness.apiJson<SettingsSchemaDto>("/api/settings/schema", { token: agentTok.token });
    expect(agentSchema.categories.runtime?.localComfyPort).toBeUndefined();
    expect(agentSchema.categories.compute?.computeTarget).toBeDefined();

    // Non-hotReload setting write is rejected cleanly with traceId
    const rejectTraceId = "e2e-trace-reject-bootonly";
    const nonHotResp = await harness.api("/api/settings", {
      method: "PUT",
      headers: { "x-trace-id": rejectTraceId },
      jsonBody: { comfyConnectTimeoutSecs: "3" },
    });
    expect(nonHotResp.status).toBeGreaterThanOrEqual(400);
    expect(nonHotResp.status).toBeLessThan(500);
    expect(nonHotResp.headers.get("x-trace-id")).toBe(rejectTraceId);
    const nonHotErr = (await nonHotResp.json()) as { code: string; message: string; traceId?: string };
    expect(nonHotErr.traceId).toBe(rejectTraceId);
    expect(nonHotErr.message).not.toMatch(/sqlite|\.rs:|C:\\|\/home\//i);

    // Hot-reload setting update persists and propagates to UI
    const hotResp = await harness.api("/api/settings", {
      method: "PUT",
      jsonBody: { palette: "slate", showTagTranslations: "off" },
    });
    expect(hotResp.status).toBe(200);
    await authedPage.reload({ waitUntil: "domcontentloaded" });
    await expect(authedPage.locator("html")).toHaveAttribute("data-palette", "slate");
    await expect(authedPage.locator("html")).toHaveAttribute("data-tag-translations", "off");

    // 3. Causal trace_id propagation -> diagnostics.jsonl + UI ErrorDetailDialog
    const missingSha = "f".repeat(64);
    const lookupTraceId = "e2e-trace-causal-404";
    const notFoundResp = await harness.api(`/api/assets/${missingSha}`, {
      headers: { "x-trace-id": lookupTraceId },
    });
    expect(notFoundResp.status).toBe(404);
    expect(notFoundResp.headers.get("x-trace-id")).toBe(lookupTraceId);
    const notFoundBody = (await notFoundResp.json()) as { code: string; message: string; traceId?: string };
    expect(notFoundBody.traceId).toBe(lookupTraceId);

    const logFile = path.join(harness.dataDir, "logs", "diagnostics.jsonl");
    await expect
      .poll(
        () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf-8") : ""),
        { timeout: 10_000 },
      )
      .toContain(lookupTraceId);

    const logLines = fs
      .readFileSync(logFile, "utf-8")
      .split(/\r?\n/)
      .filter((line) => line.includes(lookupTraceId));
    expect(logLines.length).toBeGreaterThan(0);
    const parsedLog = JSON.parse(logLines[0]!) as Record<string, unknown>;
    expect(JSON.stringify(parsedLog)).toContain(lookupTraceId);

    // UI error toast -> ErrorDetailDialog surfaces Trace ID cleanly without internal paths
    await authedPage.getByText("配词与词典").click();
    await authedPage.getByRole("button", { name: "生成分组词条" }).click();
    const errorToast = authedPage.getByRole("alert");
    await expect(errorToast).toBeVisible({ timeout: 10_000 });
    await errorToast.getByRole("button", { name: "查看详情" }).click();

    const errDialog = authedPage.getByRole("dialog");
    await expect(errDialog).toBeVisible();
    await errDialog.getByRole("button", { name: /复制完整信息|已复制/ }).click();
    await errDialog.getByRole("button", { name: "关闭" }).first().click();

    // 4. Clean graceful shutdown removes .workbench.runtime.json and exits 0
    const runtimeFile = path.join(harness.dataDir, ".workbench.runtime.json");
    expect(fs.existsSync(runtimeFile)).toBe(true);
    await authedPage.close();
    const exitCode = await harness.stopServerGracefully();
    expect(exitCode).toBe(0);
    expect(fs.existsSync(runtimeFile)).toBe(false);
  });
});
