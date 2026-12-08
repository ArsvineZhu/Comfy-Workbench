import { test as base, expect, type Page } from "@playwright/test";
import { WorkbenchE2EHarness } from "./harness.ts";

export interface ErrorAllowlist {
  allowConsolePatterns: RegExp[];
  allowHttpStatus5xx: RegExp[];
}

export interface WorkbenchFixtures {
  harness: WorkbenchE2EHarness;
  errorAllowlist: ErrorAllowlist;
  authedPage: Page;
}

export const test = base.extend<WorkbenchFixtures>({
  // oxlint-disable-next-line no-empty-pattern
  errorAllowlist: async ({}, provide) => {
    await provide({ allowConsolePatterns: [], allowHttpStatus5xx: [] });
  },

  // oxlint-disable-next-line no-empty-pattern
  harness: async ({}, provide) => {
    const instance = await WorkbenchE2EHarness.start();
    try {
      await provide(instance);
    } finally {
      await instance.stop();
    }
  },

  authedPage: async ({ page, harness, errorAllowlist }, provide) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const serverErrors: string[] = [];

    page.on("pageerror", (err) => {
      pageErrors.push(err.message || String(err));
    });
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (errorAllowlist.allowConsolePatterns.some((re) => re.test(text))) return;
      consoleErrors.push(text);
    });
    page.on("response", (resp) => {
      if (resp.status() < 500) return;
      const url = resp.url();
      if (errorAllowlist.allowHttpStatus5xx.some((re) => re.test(url))) return;
      serverErrors.push(`${resp.status()} ${url}`);
    });

    await page.goto(`${harness.baseUrl}/#token=${harness.ownerToken}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("tab", { name: "Studio" })).toBeVisible({ timeout: 20_000 });
    await page.waitForFunction(() => !window.location.hash.includes("token="), undefined, { timeout: 10_000 });

    await provide(page);

    expect(pageErrors, `Unexpected uncaught pageerror(s):\n${pageErrors.join("\n")}`).toEqual([]);
    expect(consoleErrors, `Unexpected console.error(s):\n${consoleErrors.join("\n")}`).toEqual([]);
    expect(serverErrors, `Unexpected HTTP 5xx responses:\n${serverErrors.join("\n")}`).toEqual([]);
  },
});

export { expect };
