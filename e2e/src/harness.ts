import { spawn, execFile, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { MockComfyServer } from "../sim/mock_comfy_server.ts";
import { makeMultiColorPng, makeSyntheticPng, sha256Hex } from "../sim/png.ts";
import { MockExternalHttpServer, type MockModelArtifact } from "../sim/mock_external_http.ts";
import {
  DEFAULT_SIM_STATE,
  readLockedSimState,
  updateLockedSimState,
  writeFileAtomic,
  type SimStateSnapshot,
  type TunnelInvocationRecord,
} from "../sim/sim_state.ts";

export type { SimStateSnapshot, TunnelInvocationRecord };

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

export interface ApiRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  jsonBody?: unknown;
  token?: string | null;
}

export interface TempFileResult {
  filePath: string;
  bytes: Buffer;
  sha256: string;
}

function toTomlPath(p: string): string {
  return p.replace(/\\/g, "/");
}

function buildIsolatedBaseEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      k.startsWith("COMFY_WORKBENCH_") ||
      k.startsWith("WORKBENCH_") ||
      k === "PYTHONPATH"
    ) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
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
        reject(new Error("Failed to reserve ephemeral port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function resolveBinary(name: string): string {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const candidate = path.join(REPO_ROOT, "target", "debug", `${name}${suffix}`);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Missing built Rust binary: ${candidate}. Run 'cargo build --bin ${name}' first.`);
  }
  return candidate;
}

function resolveVenvPython(): string {
  const candidates =
    process.platform === "win32"
      ? [path.join(REPO_ROOT, ".venv", "Scripts", "python.exe"), path.join(REPO_ROOT, "python", ".venv", "Scripts", "python.exe")]
      : [path.join(REPO_ROOT, ".venv", "bin", "python"), path.join(REPO_ROOT, "python", ".venv", "bin", "python")];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "python";
}

function buildSyntheticSafetensors(): Buffer {
  const header = Buffer.from(JSON.stringify({ __metadata__: { e2e: "true", format: "pt" } }), "utf-8");
  const lenPrefix = Buffer.alloc(8);
  lenPrefix.writeBigUInt64LE(BigInt(header.length), 0);
  const weights = Buffer.alloc(Math.max(0, 4096 - 8 - header.length), 0x42);
  return Buffer.concat([lenPrefix, header, weights]);
}

export class WorkbenchE2EHarness {
  public readonly tmpRoot: string;
  public readonly repoRoot: string;
  public readonly dataDir: string;
  public readonly modelsRoot: string;
  public readonly manifestPath: string;
  public readonly localConfigPath: string;
  public readonly simControlFile: string;
  public readonly sshKeyPath: string;
  public readonly sshExePath: string;
  public readonly fakeComfyDir: string;
  public readonly pythonExe: string;
  public readonly pyOverrideDir: string;
  public readonly serverBin: string;
  public readonly cliBin: string;
  public readonly spaDir: string;
  public readonly ownerToken: string;

  public readonly mockComfy = new MockComfyServer();
  public readonly mockExternal = new MockExternalHttpServer();
  public testModelArtifact!: MockModelArtifact;
  public localComfyPort = 0;
  public colabTunnelPort = 0;
  public port = 0;
  public baseUrl = "";

  private serverProc: ChildProcess | null = null;
  private serverLogs: string[] = [];
  private serverExitCode: number | null = null;

  private constructor(tmpRoot: string) {
    this.tmpRoot = tmpRoot;
    this.repoRoot = path.join(tmpRoot, "repo");
    this.dataDir = path.join(tmpRoot, "data");
    this.modelsRoot = path.join(tmpRoot, "models");
    this.manifestPath = path.join(this.repoRoot, "manifest.toml");
    this.localConfigPath = path.join(tmpRoot, "local.toml");
    this.simControlFile = path.join(tmpRoot, "sim_control.json");
    this.sshKeyPath = path.join(tmpRoot, "colab_ed25519");
    this.sshExePath = path.join(tmpRoot, process.platform === "win32" ? "fake_ssh.cmd" : "fake_ssh.sh");
    this.fakeComfyDir = path.join(tmpRoot, "fake_comfy");
    this.pythonExe = resolveVenvPython();
    this.pyOverrideDir = path.join(REPO_ROOT, "e2e", "sim", "py_override");
    this.serverBin = resolveBinary("comfy-workbench-server");
    this.cliBin = resolveBinary("workbench");
    this.spaDir = path.join(REPO_ROOT, "apps", "desktop", "dist");
    this.ownerToken = `e2e_owner_${crypto.randomBytes(16).toString("hex")}`;
  }

  static async start(): Promise<WorkbenchE2EHarness> {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cwb-e2e-"));
    const harness = new WorkbenchE2EHarness(tmpRoot);
    try {
      await harness.boot();
      return harness;
    } catch (err) {
      await harness.stop();
      throw err;
    }
  }

  private async boot(): Promise<void> {
    if (!fs.existsSync(path.join(this.spaDir, "index.html"))) {
      throw new Error(`Missing built desktop SPA at ${this.spaDir}. Run 'pnpm --dir apps/desktop run build' first.`);
    }

    await fsp.mkdir(this.repoRoot, { recursive: true });
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.mkdir(this.modelsRoot, { recursive: true });
    await fsp.mkdir(this.fakeComfyDir, { recursive: true });
    await this.stageIsolatedRepoRoot();

    await this.mockComfy.start();
    this.mockComfy.attachSimStateFile(this.simControlFile);
    await this.mockExternal.start();
    this.localComfyPort = await reserveFreePort();
    this.colabTunnelPort = await reserveFreePort();

    const artifactBytes = buildSyntheticSafetensors();
    this.testModelArtifact = this.mockExternal.registerModelArtifact(
      "/e2e/test-repo/resolve/main/e2e_test_lora.safetensors",
      artifactBytes,
    );

    await this.seedVisionModelFiles();
    await fsp.copyFile(path.join(REPO_ROOT, "e2e", "sim", "fake_local_comfy.py"), path.join(this.fakeComfyDir, "main.py"));
    await fsp.writeFile(this.sshKeyPath, "MOCK_ED25519_PRIVATE_KEY\n", "utf-8");
    await this.writeSshWrapper();
    await writeFileAtomic(this.simControlFile, JSON.stringify(DEFAULT_SIM_STATE, null, 2));
    await this.writeManifestAndLocalConfig();

    await this.spawnServer();
  }

  private async stageIsolatedRepoRoot(): Promise<void> {
    await fsp.cp(path.join(REPO_ROOT, "workflows"), path.join(this.repoRoot, "workflows"), { recursive: true });

    const configDst = path.join(this.repoRoot, "config");
    await fsp.mkdir(configDst, { recursive: true });
    await fsp.copyFile(path.join(REPO_ROOT, "config", "settings.json"), path.join(configDst, "settings.json"));

    const dictSrc = path.join(REPO_ROOT, "data", "tags", "dictionary.wbdict.zst");
    const dictDst = path.join(this.repoRoot, "data", "tags", "dictionary.wbdict.zst");
    await fsp.mkdir(path.dirname(dictDst), { recursive: true });
    try {
      await fsp.link(dictSrc, dictDst);
    } catch {
      await fsp.copyFile(dictSrc, dictDst);
    }

    const nodeSrc = path.join(REPO_ROOT, "custom_nodes", "ComfyUI-Prompt-IDE");
    const nodeDst = path.join(this.repoRoot, "custom_nodes", "ComfyUI-Prompt-IDE");
    const ignoredDirs = new Set(["__pycache__", ".ruff_cache", ".pytest_cache", "tests", "user", "color_profiles"]);
    await fsp.cp(nodeSrc, nodeDst, {
      recursive: true,
      filter: (srcPath) => {
        const base = path.basename(srcPath);
        if (ignoredDirs.has(base) || base.startsWith(".venv") || base.endsWith(".pyc")) {
          return false;
        }
        return true;
      },
    });
    await fsp.mkdir(path.join(nodeDst, "prompt_ide", "color_profiles"), { recursive: true });
  }

  private async seedVisionModelFiles(): Promise<void> {
    const rels = [
      "pixai-tagger-v1.0/model_fp16.onnx",
      "pixai-tagger-v1.0/config.json",
      "u2net/u2net.onnx",
      "watermark/yolo11.onnx",
    ];
    for (const rel of rels) {
      const target = path.join(this.dataDir, "vision_models", rel);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, JSON.stringify({ e2eMockModel: rel }), "utf-8");
    }
  }

  private async writeSshWrapper(): Promise<void> {
    const script = path.join(REPO_ROOT, "e2e", "sim", "fake_ssh_tunnel.py");
    if (process.platform === "win32") {
      const content = `@echo off\r\n"${this.pythonExe}" "${script}" %*\r\n`;
      await fsp.writeFile(this.sshExePath, content, "utf-8");
    } else {
      const content = `#!/bin/sh\nexec "${this.pythonExe}" "${script}" "$@"\n`;
      await fsp.writeFile(this.sshExePath, content, "utf-8");
      await fsp.chmod(this.sshExePath, 0o755);
    }
  }

  private async writeManifestAndLocalConfig(): Promise<void> {
    const baseManifest = await fsp.readFile(path.join(REPO_ROOT, "manifest.toml"), "utf-8");
    const extraModelToml = [
      "",
      "[[models]]",
      'id = "e2e_test_model"',
      'dest = "models/loras"',
      'save_as = "e2e_test_lora.safetensors"',
      'source = "hf"',
      'group = "extra_loras"',
      'url = "https://huggingface.co/e2e/test-repo/resolve/main/e2e_test_lora.safetensors"',
      `bytes = ${this.testModelArtifact.bytes}`,
      `sha256 = "${this.testModelArtifact.sha256}"`,
      "",
    ].join("\n");
    await fsp.writeFile(this.manifestPath, baseManifest + extraModelToml, "utf-8");

    const localToml = [
      "[local]",
      'mode = "managed"',
      `comfy_root = "${toTomlPath(this.fakeComfyDir)}"`,
      `models_root = "${toTomlPath(this.modelsRoot)}"`,
      'listen = "127.0.0.1"',
      `port = ${this.localComfyPort}`,
      "",
      "[models]",
      `hf_endpoint = "${this.mockExternal.baseUrl}"`,
      "",
      "[colab]",
      'gpu = "L4"',
      'session = "comfy-l4"',
      `local_port = ${this.colabTunnelPort}`,
      'stage_profile = "wai"',
      'stage_source = "auto"',
      `ssh_key_path = "${toTomlPath(this.sshKeyPath)}"`,
      "ssh_connect_timeout = 8",
      "ssh_startup_timeout = 12",
      "",
    ].join("\n");
    await fsp.writeFile(this.localConfigPath, localToml, "utf-8");
  }

  public workerEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...buildIsolatedBaseEnv(),
      PYTHONPATH: this.pyOverrideDir,
      PYTHONUTF8: "1",
      PYTHONUNBUFFERED: "1",
      E2E_SIM_CONTROL_FILE: this.simControlFile,
      E2E_MOCK_COMFY_PORT: String(this.mockComfy.serverPort),
      COMFY_WORKBENCH_SSH_EXE: this.sshExePath,
      COMFY_WORKBENCH_COLAB_RETRY_DELAY_MS: "25",
      COMFY_WORKBENCH_EPHEMERAL_SECRETS: "1",
      COMFY_WORKBENCH_MANIFEST: this.manifestPath,
      COMFY_WORKBENCH_LOCAL_CONFIG: this.localConfigPath,
      COMFY_WORKBENCH_PYTHON: this.pythonExe,
      ...extra,
    };
  }

  public cliEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...this.workerEnv(),
      COMFY_WORKBENCH_DATA_DIR: this.dataDir,
      COMFY_WORKBENCH_URL: this.baseUrl,
      COMFY_WORKBENCH_TOKEN: this.ownerToken,
      ...extra,
    };
  }

  private async spawnServer(): Promise<void> {
    const args = [
      "--desktop-sidecar",
      "--spa-dir",
      this.spaDir,
      "--data-dir",
      this.dataDir,
      "--repo-root",
      this.repoRoot,
      "--local-config",
      this.localConfigPath,
      "--manifest",
      this.manifestPath,
      "--python",
      this.pythonExe,
      "--ephemeral-secrets",
      "--token",
      this.ownerToken,
      "--port",
      "0",
    ];
    const child = spawn(this.serverBin, args, {
      cwd: this.repoRoot,
      env: this.workerEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.serverProc = child;
    this.serverExitCode = null;
    child.once("exit", (code) => {
      this.serverExitCode = code;
    });

    const boundUrl = await new Promise<string>((resolve, reject) => {
      let stdoutBuf = "";
      const timer = setTimeout(() => {
        reject(new Error(`Server startup timed out.\nLogs:\n${this.serverLogs.join("")}`));
      }, 20_000);

      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf-8");
        this.serverLogs.push(text);
        stdoutBuf += text;
        for (const line of stdoutBuf.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.startsWith("{")) {
            try {
              const parsed = JSON.parse(trimmed) as { event?: string; port?: number };
              if (parsed.event === "ready" && typeof parsed.port === "number") {
                clearTimeout(timer);
                resolve(`http://127.0.0.1:${parsed.port}`);
                return;
              }
            } catch {
              // Wait for complete JSON line.
            }
          }
        }
        const match = stdoutBuf.match(/https?:\/\/127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        this.serverLogs.push(chunk.toString("utf-8"));
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early with code ${code}.\nLogs:\n${this.serverLogs.join("")}`));
      });
    });

    this.baseUrl = boundUrl;
    this.port = Number(new URL(boundUrl).port);
    await this.waitForHealth();
  }

  public async waitForHealth(): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const resp = await fetch(`${this.baseUrl}/health`);
        if (resp.ok) {
          const body = (await resp.json()) as { ok?: boolean };
          if (body.ok) return;
        }
      } catch {
        // Retry until ready.
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for /health at ${this.baseUrl}`);
  }

  public async api(routePath: string, opts: ApiRequestOptions = {}): Promise<Response> {
    const cleanPath = routePath.startsWith("/") ? routePath : `/${routePath}`;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const hasExplicitAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
    const token = opts.token === undefined ? (hasExplicitAuth ? null : this.ownerToken) : opts.token;
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }
    let body = opts.body;
    if (opts.jsonBody !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.jsonBody);
    }
    return await fetch(`${this.baseUrl}${cleanPath}`, {
      method: opts.method ?? (body !== undefined ? "POST" : "GET"),
      headers,
      body,
    });
  }

  public async apiJson<T = unknown>(routePath: string, opts: ApiRequestOptions = {}): Promise<T> {
    const resp = await this.api(routePath, opts);
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`API ${opts.method ?? "GET"} ${routePath} failed (${resp.status}): ${text}`);
    }
    return JSON.parse(text) as T;
  }

  public async readSimState(): Promise<SimStateSnapshot> {
    return await readLockedSimState(this.simControlFile);
  }

  public async updateSimState(patch: Partial<SimStateSnapshot>): Promise<SimStateSnapshot> {
    return await updateLockedSimState(this.simControlFile, patch);
  }

  private async writeTempBytes(filename: string, bytes: Buffer): Promise<TempFileResult> {
    const filePath = path.join(this.tmpRoot, filename);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.writeFile(filePath, bytes);
    return { filePath, bytes, sha256: sha256Hex(bytes) };
  }

  public async createTempPngFile(
    filename: string,
    opts?: { width?: number; height?: number; rgba?: readonly [number, number, number, number]; nsfw?: boolean },
  ): Promise<TempFileResult> {
    const bytes = makeSyntheticPng({
      width: opts?.width ?? 64,
      height: opts?.height ?? 64,
      rgba: opts?.rgba ?? [56, 132, 224, 255],
      textChunks: opts?.nsfw ? { e2e_nsfw: "1" } : undefined,
    });
    return await this.writeTempBytes(filename, bytes);
  }

  public async createMultiColorPngFile(
    filename: string,
    opts?: {
      width?: number;
      height?: number;
      bands?: ReadonlyArray<readonly [number, number, number, number]>;
      layout?: "horizontal" | "vertical" | "quadrants";
      textChunks?: Readonly<Record<string, string>>;
    },
  ): Promise<TempFileResult> {
    const bytes = makeMultiColorPng(opts);
    return await this.writeTempBytes(filename, bytes);
  }

  public async createLowResPngFile(
    filename: string,
    opts?: {
      width?: number;
      height?: number;
      rgba?: readonly [number, number, number, number];
      textChunks?: Readonly<Record<string, string>>;
    },
  ): Promise<TempFileResult> {
    const bytes = makeSyntheticPng({
      width: opts?.width ?? 128,
      height: opts?.height ?? 128,
      rgba: opts?.rgba ?? [96, 140, 200, 255],
      textChunks: opts?.textChunks,
    });
    return await this.writeTempBytes(filename, bytes);
  }

  public async createCorruptFile(
    filename: string,
    contents?: Buffer | string,
  ): Promise<TempFileResult> {
    const bytes =
      contents === undefined
        ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef])
        : typeof contents === "string"
          ? Buffer.from(contents, "utf-8")
          : contents;
    return await this.writeTempBytes(filename, bytes);
  }

  public async createTaggedPngFile(
    filename: string,
    opts: {
      width?: number;
      height?: number;
      rgba?: readonly [number, number, number, number];
      bands?: ReadonlyArray<readonly [number, number, number, number]>;
      layout?: "horizontal" | "vertical" | "quadrants";
      nsfw?: boolean;
      watermarkMode?: "clean" | "default" | "multi" | number;
      tags?: ReadonlyArray<string>;
      characterTags?: ReadonlyArray<string>;
      lighting?: string;
      extraText?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<TempFileResult> {
    const textChunks: Record<string, string> = { ...(opts.extraText ?? {}) };
    if (opts.nsfw) textChunks.e2e_nsfw = "1";
    if (opts.watermarkMode !== undefined) textChunks.e2e_watermarks = String(opts.watermarkMode);
    if (opts.tags && opts.tags.length > 0) textChunks.e2e_tags = opts.tags.join(",");
    if (opts.characterTags && opts.characterTags.length > 0) {
      textChunks.e2e_character_tags = opts.characterTags.join(",");
    }
    if (opts.lighting) textChunks.e2e_lighting = opts.lighting;

    const bytes =
      opts.bands && opts.bands.length > 0
        ? makeMultiColorPng({
            width: opts.width ?? 128,
            height: opts.height ?? 128,
            bands: opts.bands,
            layout: opts.layout,
            textChunks,
          })
        : makeSyntheticPng({
            width: opts.width ?? 128,
            height: opts.height ?? 128,
            rgba: opts.rgba ?? [72, 136, 214, 255],
            textChunks,
          });
    return await this.writeTempBytes(filename, bytes);
  }

  public getLogs(): string {
    return this.serverLogs.join("");
  }

  public async stopServerGracefully(): Promise<number | null> {
    const child = this.serverProc;
    if (!child) return this.serverExitCode;
    this.serverProc = null;
    if (child.exitCode === null) {
      child.stdin?.end();
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 4_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!exited && child.pid !== undefined) {
        if (process.platform === "win32") {
          await execFileAsync("taskkill", ["/PID", String(child.pid), "/T", "/F"]).catch(() => undefined);
        } else {
          child.kill("SIGTERM");
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    }
    return this.serverExitCode ?? child.exitCode;
  }

  public async stop(): Promise<void> {
    await this.stopServerGracefully();
    await this.mockComfy.stop().catch(() => undefined);
    await this.mockExternal.stop().catch(() => undefined);
    await fsp.rm(this.tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }).catch(() => undefined);
  }
}
