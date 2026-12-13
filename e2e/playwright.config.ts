import fs from "node:fs";
import path from "node:path";
import { chromium, defineConfig } from "@playwright/test";

function resolveChromiumExecutable(): string | undefined {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }
  const bundled = chromium.executablePath();
  if (bundled && fs.existsSync(bundled)) {
    return bundled;
  }
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "ms-playwright") : undefined,
    process.env.HOME ? path.join(process.env.HOME, ".cache", "ms-playwright") : undefined,
  ].filter((v): v is string => Boolean(v));

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("chromium-"))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const dir of dirs) {
      const candidates =
        process.platform === "win32"
          ? [path.join(root, dir.name, "chrome-win64", "chrome.exe"), path.join(root, dir.name, "chrome-win", "chrome.exe")]
          : [path.join(root, dir.name, "chrome-linux", "chrome"), path.join(root, dir.name, "chrome-linux64", "chrome")];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

const chromiumExe = resolveChromiumExecutable();

export default defineConfig({
  testDir: "./specs",
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 12_000,
  },
  reporter: [["list"]],
  use: {
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: chromiumExe ? { executablePath: chromiumExe } : {},
  },
});
