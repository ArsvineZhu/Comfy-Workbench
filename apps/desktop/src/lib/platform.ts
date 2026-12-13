import { invoke, isTauri } from "@tauri-apps/api/core";
import { readStorage, writeStorage } from "@/lib/storage";

export interface BackendConfig {
  baseUrl: string;
  token: string;
  spawnError?: string | null;
}

const TOKEN_STORAGE_KEY = "workbench.sessionToken";
let cachedTauriConfig: BackendConfig | null = null;
let pendingTauriConfig: Promise<BackendConfig> | null = null;
let cachedBrowserToken = "";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && (isTauri() || "__TAURI_INTERNALS__" in window);
}

export function canCaptureScreen(): boolean {
  return isTauriRuntime();
}

export function canOpenLocalPath(): boolean {
  return isTauriRuntime();
}

export function readBrowserBootstrapToken(): string {
  if (typeof window === "undefined") {
    return "";
  }
  const hash = window.location.hash;
  if (hash.startsWith("#token=")) {
    const raw = hash.slice("#token=".length).split("&")[0] ?? "";
    const decoded = decodeURIComponent(raw).trim();
    if (decoded) {
      cachedBrowserToken = decoded;
      writeStorage(TOKEN_STORAGE_KEY, decoded, "session");
    }
    const cleanUrl = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState(null, "", cleanUrl);
    return decoded;
  }
  if (cachedBrowserToken) {
    return cachedBrowserToken;
  }
  const stored = readStorage(TOKEN_STORAGE_KEY, "session") ?? "";
  if (stored) {
    cachedBrowserToken = stored;
  }
  return stored;
}

export function getCachedBackendConfigSync(): BackendConfig | null {
  if (isTauriRuntime()) {
    return cachedTauriConfig;
  }
  return { baseUrl: "", token: readBrowserBootstrapToken() };
}

export async function getBackendConfig(): Promise<BackendConfig> {
  if (!isTauriRuntime()) {
    return { baseUrl: "", token: readBrowserBootstrapToken() };
  }
  if (cachedTauriConfig && !cachedTauriConfig.spawnError) {
    return cachedTauriConfig;
  }
  pendingTauriConfig ??= invoke<BackendConfig>("get_backend_config")
    .then((config) => {
      cachedTauriConfig = config.spawnError ? null : config;
      return config;
    })
    .finally(() => { pendingTauriConfig = null; });
  return pendingTauriConfig;
}

export async function restartBackend(): Promise<BackendConfig> {
  if (!isTauriRuntime()) {
    return { baseUrl: "", token: readBrowserBootstrapToken() };
  }
  cachedTauriConfig = null;
  pendingTauriConfig = invoke<BackendConfig>("restart_backend")
    .then((config) => {
      cachedTauriConfig = config.spawnError ? null : config;
      return config;
    })
    .finally(() => { pendingTauriConfig = null; });
  return pendingTauriConfig;
}

async function blobToPngBase64(blob: Blob): Promise<string | null> {
  if (blob.type === "image/png") {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : null);
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("image decode failed"));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return null;
    }
    ctx.drawImage(img, 0, 0);
    const dataUrl = canvas.toDataURL("image/png");
    const comma = dataUrl.indexOf(",");
    return comma >= 0 ? dataUrl.slice(comma + 1) : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readClipboardImagePng(): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>("read_clipboard_image_png");
  }
  if (typeof navigator === "undefined" || !navigator.clipboard?.read) {
    return null;
  }
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((type) => type.startsWith("image/"));
      if (!imgType) {
        continue;
      }
      const blob = await item.getType(imgType);
      return blobToPngBase64(blob);
    }
    return null;
  } catch {
    return null;
  }
}

export async function copyText(text: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await invoke("write_clipboard_text", { text });
      return;
    } catch {
      // Fall back to navigator clipboard if Tauri command fails.
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
  }
}

export async function captureScreenPng(): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>("capture_screen_png");
  }
  return null;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("open_external_url", { url });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export async function openLocalPath(path: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke("open_local_path", { path });
  }
}
