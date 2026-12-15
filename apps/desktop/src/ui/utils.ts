import type { ProposalInterceptResult } from "@comfy-workbench/protocol";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { isWorkbenchError } from "@/infra/ipc";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 100 || unitIdx === 0 ? Math.round(value) : value.toFixed(1)} ${units[unitIdx]}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "—";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m ${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  return `${hours}h ${mins % 60}m`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  return formatDurationMs(seconds * 1000);
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function shortModelName(name: string | null | undefined): string {
  if (!name) return "—";
  const base = name.split(/[/\\]/).pop() ?? name;
  return base.replace(/\.(safetensors|ckpt|pt|pth|bin|onnx)$/i, "");
}

export function errorMessage(err: unknown): string {
  if (isWorkbenchError(err)) {
    return err.api.message || err.api.code;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return String(err ?? "");
}

export function formatBinaryBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GiB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function formatWorkbenchError(err: unknown): { message: string; traceId?: string } {
  if (isWorkbenchError(err)) {
    const base = err.api.message?.trim() || err.api.code;
    return {
      message: err.api.suggestion ? `${base} (${err.api.suggestion})` : base,
      traceId: err.api.traceId,
    };
  }
  return { message: err instanceof Error ? err.message : String(err ?? "") };
}

export function isProposalIntercept(value: unknown): value is ProposalInterceptResult {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as Record<string, unknown>;
  return "proposal" in rec && !("sha256" in rec) && !("summary" in rec) && !("projectName" in rec);
}

export function blobToBase64(file: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = typeof reader.result === "string" ? reader.result : "";
      const idx = str.indexOf(",");
      resolve(idx >= 0 ? str.slice(idx + 1) : str);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

export interface DragPointBox {
  readonly sx: number;
  readonly sy: number;
  readonly cx: number;
  readonly cy: number;
}

export function toNormalizedPoint(el: Element | null, clientX: number, clientY: number) {
  const rect = el?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  return {
    x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
  };
}

export function rectFromDrag(drag: DragPointBox) {
  const x = Number(Math.min(drag.sx, drag.cx).toFixed(4));
  const y = Number(Math.min(drag.sy, drag.cy).toFixed(4));
  const w = Number(Math.abs(drag.cx - drag.sx).toFixed(4));
  const h = Number(Math.abs(drag.cy - drag.sy).toFixed(4));
  return { x, y, w, h };
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
