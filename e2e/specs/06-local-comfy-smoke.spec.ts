import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const COMFY_DIR = "C:/Users/Arsvine/AppData/Local/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI";
const COMFY_MAIN = path.join(COMFY_DIR, "main.py");
const COMFY_PYTHON = path.join(COMFY_DIR, ".venv", "Scripts", "python.exe");
const HAS_LOCAL_COMFY = process.platform === "win32" && fs.existsSync(COMFY_MAIN) && fs.existsSync(COMFY_PYTHON);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function cleanEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("COMFY_WORKBENCH_") && !k.startsWith("WORKBENCH_") && k !== "PYTHONPATH") {
      out[k] = v;
    }
  }
  return out;
}

async function reserveFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to reserve free port"));
        return;
      }
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function terminateProcessTree(proc: ChildProcess | null, tryStdinEof: boolean): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  if (tryStdinEof) {
    proc.stdin?.end();
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3_000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (exited) return;
  }
  if (proc.pid !== undefined) {
    if (process.platform === "win32") {
      await execFileAsync("taskkill", ["/PID", String(proc.pid), "/T", "/F"]).catch(() => undefined);
    } else {
      proc.kill("SIGTERM");
    }
  }
  await new Promise<void>((resolve) => {
    if (proc.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 3_000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test.describe("06 Isolated Local ComfyUI Smoke", () => {
  test("boots real ComfyUI on an ephemeral port, probes via comfy-workbench-server, and runs EmptyImage -> SaveImage", async () => {
    test.skip(!HAS_LOCAL_COMFY, "Local ComfyUI installation not found on this host");
    test.setTimeout(120_000);

    const suffix = process.platform === "win32" ? ".exe" : "";
    const serverBin = path.join(REPO_ROOT, "target", "debug", `comfy-workbench-server${suffix}`);
    const spaDir = path.join(REPO_ROOT, "apps", "desktop", "dist");
    const repoPython = path.join(REPO_ROOT, ".venv", "Scripts", "python.exe");
    expect(fs.existsSync(serverBin)).toBe(true);
    expect(fs.existsSync(path.join(spaDir, "index.html"))).toBe(true);

    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cwb-real-comfy-"));
    const dataDir = path.join(tmpRoot, "data");
    const repoStage = path.join(tmpRoot, "repo");
    const outDir = path.join(tmpRoot, "output");
    const localTomlPath = path.join(tmpRoot, "local.toml");
    const ownerToken = `smoke_${crypto.randomBytes(12).toString("hex")}`;
    const comfyPort = await reserveFreePort();

    let comfyProc: ChildProcess | null = null;
    let serverProc: ChildProcess | null = null;
    const comfyLogs: string[] = [];
    const serverLogs: string[] = [];

    try {
      await fsp.mkdir(dataDir, { recursive: true });
      await fsp.mkdir(outDir, { recursive: true });
      await fsp.mkdir(path.join(repoStage, "config"), { recursive: true });
      await fsp.mkdir(path.join(repoStage, "data", "tags"), { recursive: true });
      await fsp.cp(path.join(REPO_ROOT, "workflows"), path.join(repoStage, "workflows"), { recursive: true });
      await fsp.copyFile(path.join(REPO_ROOT, "config", "settings.json"), path.join(repoStage, "config", "settings.json"));
      await fsp.copyFile(
        path.join(REPO_ROOT, "data", "tags", "dictionary.wbdict.zst"),
        path.join(repoStage, "data", "tags", "dictionary.wbdict.zst"),
      );
      await fsp.writeFile(
        localTomlPath,
        [
          "[local]",
          'mode = "external"',
          `comfy_root = "${COMFY_DIR.replace(/\\/g, "/")}"`,
          'listen = "127.0.0.1"',
          `port = ${comfyPort}`,
          "",
        ].join("\n"),
        "utf-8",
      );

      comfyProc = spawn(
        COMFY_PYTHON,
        [COMFY_MAIN, "--listen", "127.0.0.1", "--port", String(comfyPort), "--output-directory", outDir, "--disable-auto-launch"],
        { cwd: COMFY_DIR, env: { ...cleanEnv(), PYTHONUTF8: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      comfyProc.stdout?.on("data", (d: Buffer) => comfyLogs.push(d.toString("utf-8")));
      comfyProc.stderr?.on("data", (d: Buffer) => comfyLogs.push(d.toString("utf-8")));

      serverProc = spawn(
        serverBin,
        [
          "--desktop-sidecar",
          "--spa-dir",
          spaDir,
          "--data-dir",
          dataDir,
          "--repo-root",
          repoStage,
          "--local-config",
          localTomlPath,
          "--manifest",
          path.join(REPO_ROOT, "manifest.toml"),
          "--python",
          fs.existsSync(repoPython) ? repoPython : "python",
          "--ephemeral-secrets",
          "--token",
          ownerToken,
          "--port",
          "0",
        ],
        { cwd: repoStage, env: { ...cleanEnv(), PYTHONUTF8: "1" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      serverProc.stderr?.on("data", (d: Buffer) => serverLogs.push(d.toString("utf-8")));

      const serverUrl = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`Server start timeout:\n${serverLogs.join("")}`)), 20_000);
        serverProc?.stdout?.on("data", (d: Buffer) => {
          const text = d.toString("utf-8");
          serverLogs.push(text);
          buf += text;
          for (const line of buf.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            try {
              const parsed = JSON.parse(trimmed) as { event?: string; port?: number };
              if (parsed.event === "ready" && typeof parsed.port === "number") {
                clearTimeout(timer);
                resolve(`http://127.0.0.1:${parsed.port}`);
                return;
              }
            } catch {
              // wait for complete line
            }
          }
        });
        serverProc?.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Server exited early (${code}):\n${serverLogs.join("")}`));
        });
      });

      const comfyBase = `http://127.0.0.1:${comfyPort}`;
      try {
        await expect
          .poll(
            async () => {
              if (comfyProc?.exitCode !== null) {
                throw new Error(`ComfyUI exited early (${comfyProc?.exitCode}):\n${comfyLogs.join("")}`);
              }
              const res = await fetch(`${comfyBase}/system_stats`).catch(() => null);
              return res?.ok ?? false;
            },
            { timeout: 90_000, intervals: [250] },
          )
          .toBe(true);
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\nComfyUI logs:\n${comfyLogs.join("")}`,
          { cause: err },
        );
      }

      const statusRes = await fetch(`${serverUrl}/api/compute/status`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      expect(statusRes.ok).toBe(true);
      const status = (await statusRes.json()) as {
        active?: { id: string; online: boolean; url: string };
        instances: Array<{ id: string; kind: string; online: boolean; managed: boolean; url: string; checkpointCount?: number; loraCount?: number }>;
      };
      const localInst = status.instances.find((inst) => inst.kind === "local" && inst.url === comfyBase);
      expect(localInst?.online).toBe(true);
      expect(localInst?.managed).toBe(false);
      expect(typeof localInst?.checkpointCount).toBe("number");
      expect(typeof localInst?.loraCount).toBe("number");

      const objRes = await fetch(`${comfyBase}/object_info/EmptyImage`);
      expect(objRes.ok).toBe(true);

      const promptRes = await fetch(`${comfyBase}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "cwb-smoke",
          prompt: {
            "1": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 3368601 } },
            "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "cwb_smoke" } },
          },
        }),
      });
      expect(promptRes.ok).toBe(true);
      const { prompt_id: promptId } = (await promptRes.json()) as { prompt_id: string };
      expect(promptId).toBeTruthy();

      await expect
        .poll(
          async () => {
            const histRes = await fetch(`${comfyBase}/history/${promptId}`);
            if (!histRes.ok) return false;
            const hist = (await histRes.json()) as Record<string, { status?: { completed?: boolean } }>;
            return hist[promptId]?.status?.completed === true;
          },
          { timeout: 25_000, intervals: [200] },
        )
        .toBe(true);

      const outFiles = (await fsp.readdir(outDir)).filter((name) => name.startsWith("cwb_smoke") && name.endsWith(".png"));
      expect(outFiles.length).toBeGreaterThan(0);
      const pngBytes = await fsp.readFile(path.join(outDir, outFiles[0]!));
      expect(pngBytes.byteLength).toBeGreaterThan(100);
      expect(pngBytes.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    } finally {
      await terminateProcessTree(serverProc, true);
      await terminateProcessTree(comfyProc, false);
      await fsp.rm(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined);
    }
  });
});
