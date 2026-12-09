import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

export interface TunnelInvocationRecord {
  argv: string[];
  localPort: number | null;
  keyPath: string | null;
  pid: number;
}

export interface SimStateSnapshot {
  authenticated: boolean;
  account: string | null;
  sessions: Array<{
    name: string;
    endpoint: string;
    hardware: string;
    shape: string;
    variant: string;
    isTracked: boolean;
  }>;
  driveMounted: boolean;
  createFail503Count: number;
  createBlockSeconds: number;
  mountPromptOnce: boolean;
  mountPromptReplies: string[];
  fail429Once: boolean;
  clearedSshCount: number;
  trainPollStep: number;
  trainStopped: boolean;
  trainRunning: boolean;
  trainResumed: boolean;
  trainFailExitCode: number | null;
  baseModelReady: boolean;
  remoteCheckpoints: Record<string, string[]>;
  deployedLoras: string[];
  crashVisionOnce: boolean;
  crashVisionAlways: boolean;
  crashVisionStderr: string;
  injectCrashMethod: string | null;
  visionForceNsfw: boolean;
  visionWatermarkMode: "default" | "clean" | "multi" | string;
  cvStrictColors: boolean;
  uploadCount: number;
  uploadSshFallback: boolean;
  invalidOauthCode: string | null;
  usageError: string | null;
  visionBatchPartialFail: string[];
  tunnelInvocations: TunnelInvocationRecord[];
  tunnelDropAfterSeconds: number;
  execScripts: string[];
}

export const DEFAULT_SIM_STATE: SimStateSnapshot = {
  authenticated: true,
  account: "e2e-user@example.com",
  sessions: [],
  driveMounted: false,
  createFail503Count: 0,
  createBlockSeconds: 0,
  mountPromptOnce: false,
  mountPromptReplies: [],
  fail429Once: false,
  clearedSshCount: 0,
  trainPollStep: 0,
  trainStopped: false,
  trainRunning: false,
  trainResumed: false,
  trainFailExitCode: null,
  baseModelReady: true,
  remoteCheckpoints: {},
  deployedLoras: [],
  crashVisionOnce: false,
  crashVisionAlways: false,
  crashVisionStderr: "simulated onnxruntime fatal crash",
  injectCrashMethod: null,
  visionForceNsfw: false,
  visionWatermarkMode: "default",
  cvStrictColors: false,
  uploadCount: 0,
  uploadSshFallback: false,
  invalidOauthCode: null,
  usageError: null,
  visionBatchPartialFail: [],
  tunnelInvocations: [],
  tunnelDropAfterSeconds: 0,
  execScripts: [],
};

export async function withSimStateLock<T>(controlFile: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${controlFile}.lock`;
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 5_000;
  let handle: fsp.FileHandle | null = null;
  while (Date.now() < deadline) {
    try {
      handle = await fsp.open(lockPath, "wx");
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const stat = await fsp.stat(lockPath);
        if (Date.now() - stat.mtimeMs > 5_000) {
          await fsp.unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // Lock disappeared concurrently.
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  try {
    return await fn();
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
      await fsp.unlink(lockPath).catch(() => undefined);
    }
  }
}

export async function writeFileAtomic(targetPath: string, payload: string): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`,
  );
  await fsp.writeFile(tmpPath, payload, "utf-8");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await fsp.rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "EPERM" || code === "EACCES") && attempt < 7) {
        await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  await fsp.writeFile(targetPath, payload, "utf-8");
  await fsp.unlink(tmpPath).catch(() => undefined);
}

export async function readLockedSimState(controlFile: string): Promise<SimStateSnapshot> {
  return await withSimStateLock(controlFile, async () => {
    const raw = await fsp.readFile(controlFile, "utf-8");
    return { ...DEFAULT_SIM_STATE, ...(JSON.parse(raw) as Partial<SimStateSnapshot>) };
  });
}

export async function updateLockedSimState(
  controlFile: string,
  patch: Partial<SimStateSnapshot>,
): Promise<SimStateSnapshot> {
  return await withSimStateLock(controlFile, async () => {
    const raw = await fsp.readFile(controlFile, "utf-8");
    const current = { ...DEFAULT_SIM_STATE, ...(JSON.parse(raw) as Partial<SimStateSnapshot>) };
    const next = { ...current, ...patch };
    await writeFileAtomic(controlFile, JSON.stringify(next, null, 2));
    return next;
  });
}
