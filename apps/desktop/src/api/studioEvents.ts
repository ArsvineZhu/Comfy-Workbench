import type { NsfwVerdict } from "@/lib/nsfw";
import { getBackendConfig } from "@/lib/platform";
import type { StudioInstancesResponse } from "./compute";
import { appendAuthToken } from "./http";

export type StudioComfyEvent =
  | { type: "instance"; data: StudioInstancesResponse }
  | { type: "preview"; promptId: string; nodeId: string | null; dataUrl: string }
  | { type: "progress"; data: { value?: number; max?: number; prompt_id?: string; node?: string } }
  | { type: "executing"; data: { node?: string | null; prompt_id?: string } };

interface NsfwVerdictSsePayload {
  key: string;
  verdict: NsfwVerdict;
}

interface BatchStatusSsePayload {
  id: string;
  updatedAt: string;
  outputChanged: boolean;
}

interface EventSubscriber {
  onComfy?: (event: StudioComfyEvent) => void;
  onNsfwVerdict?: (payload: NsfwVerdictSsePayload) => void;
  onInstanceStatus?: (state: StudioInstancesResponse) => void;
  onBatchStatus?: (payload: BatchStatusSsePayload) => void;
  onStatusChange?: (connected: boolean) => void;
}

const subscribers = new Set<EventSubscriber>();
let activeSource: EventSource | null = null;
let connectionSeq = 0;
let isConnected = false;

function broadcastStatus(connected: boolean): void {
  if (isConnected === connected) {
    return;
  }
  isConnected = connected;
  for (const sub of subscribers) {
    sub.onStatusChange?.(connected);
  }
}

function dispatchNsfw(payload: unknown): void {
  if (typeof payload !== "object" || payload === null) {
    return;
  }
  const rec = payload as Record<string, unknown>;
  const key = typeof rec.key === "string" ? rec.key : "";
  const verdict = rec.verdict;
  if (!key || typeof verdict !== "object" || verdict === null) {
    return;
  }
  const normalized: NsfwVerdictSsePayload = { key, verdict: verdict as NsfwVerdict };
  for (const sub of subscribers) {
    sub.onNsfwVerdict?.(normalized);
  }
}

function dispatchInstanceStatus(payload: unknown): void {
  if (typeof payload !== "object" || payload === null) {
    return;
  }
  const rec = payload as Record<string, unknown>;
  if (typeof rec.active !== "object" || rec.active === null || !Array.isArray(rec.instances)) {
    return;
  }
  const state = payload as StudioInstancesResponse;
  for (const sub of subscribers) {
    sub.onInstanceStatus?.(state);
  }
}

function dispatchBatchStatus(payload: unknown): void {
  if (typeof payload !== "object" || payload === null) return;
  const { id, updatedAt, outputChanged } = payload as Record<string, unknown>;
  if (typeof id !== "string" || typeof updatedAt !== "string") return;
  for (const sub of subscribers) {
    sub.onBatchStatus?.({ id, updatedAt, outputChanged: outputChanged === true });
  }
}

function ensureConnected(): void {
  if (activeSource || subscribers.size === 0 || typeof EventSource === "undefined") {
    return;
  }
  const mySeq = ++connectionSeq;
  void getBackendConfig().then((cfg) => {
    if (mySeq !== connectionSeq || subscribers.size === 0 || activeSource) {
      return;
    }
    const url = appendAuthToken(`${cfg.baseUrl}/api/studio/events`);
    const es = new EventSource(url);
    activeSource = es;

    es.onopen = () => {
      broadcastStatus(true);
    };
    es.onerror = () => {
      broadcastStatus(false);
    };
    es.addEventListener("nsfw_verdict", (ev) => {
      if (!(ev instanceof MessageEvent) || typeof ev.data !== "string") {
        return;
      }
      try {
        dispatchNsfw(JSON.parse(ev.data));
      } catch {
        // Ignore malformed SSE payload.
      }
    });
    es.addEventListener("instance_status", (ev) => {
      if (!(ev instanceof MessageEvent) || typeof ev.data !== "string") {
        return;
      }
      try {
        dispatchInstanceStatus(JSON.parse(ev.data));
      } catch {
        // Ignore malformed SSE payload.
      }
    });
    es.addEventListener("comfy", (ev) => {
      if (!(ev instanceof MessageEvent) || typeof ev.data !== "string") {
        return;
      }
      try {
        const parsed = JSON.parse(ev.data) as Record<string, unknown>;
        if (parsed.type === "nsfw_verdict") {
          dispatchNsfw(parsed.data ?? parsed);
          return;
        }
        if (parsed.type === "instance_status") {
          dispatchInstanceStatus(parsed.data ?? parsed);
          return;
        }
        if (parsed.type === "batch_status") {
          dispatchBatchStatus(parsed.data ?? parsed);
          return;
        }
        const comfyEvent = parsed as unknown as StudioComfyEvent;
        if (comfyEvent.type === "instance") {
          dispatchInstanceStatus(comfyEvent.data);
        }
        for (const sub of subscribers) {
          sub.onComfy?.(comfyEvent);
        }
      } catch {
        // Ignore malformed SSE frame.
      }
    });
  });
}

function teardownIfIdle(): void {
  if (subscribers.size > 0) {
    return;
  }
  connectionSeq += 1;
  if (activeSource) {
    activeSource.close();
    activeSource = null;
  }
  isConnected = false;
}

export function subscribeStudioEvents(sub: EventSubscriber): () => void {
  subscribers.add(sub);
  sub.onStatusChange?.(isConnected);
  ensureConnected();
  return () => {
    subscribers.delete(sub);
    sub.onStatusChange?.(false);
    teardownIfIdle();
  };
}
