import type { NsfwVerdict } from "@/lib/nsfw";
import { getBackendConfig } from "@/lib/platform";
import type { StudioInstancesResponse } from "./compute";
import type { ArchivedRunOutput, RunParamsSnapshot } from "./history";
import { appendAuthToken } from "./http";

type StudioComfyEvent =
  | { type: "instance"; data: StudioInstancesResponse }
  | { type: "preview"; dataUrl: string }
  | { type: "progress"; data: { value?: number; max?: number; prompt_id?: string; node?: string } }
  | { type: "executing"; data: { node?: string | null; prompt_id?: string } }
  | {
      type: "execution_error";
      data: {
        prompt_id?: string;
        node_id?: string;
        node_type?: string;
        exception_message?: string;
        exception_type?: string;
        traceback?: string[];
      };
    }
  | { type: "execution_interrupted"; data: { prompt_id?: string } }
  | {
      type: "run_finished";
      data: {
        promptId: string;
        submissionId: string;
        state: string;
        outputs: ArchivedRunOutput[];
        params?: RunParamsSnapshot;
        createdAt?: string;
        updatedAt?: string;
      };
    };

interface NsfwVerdictSsePayload {
  key: string;
  verdict: NsfwVerdict;
}

interface EventSubscriber {
  onComfy?: (event: StudioComfyEvent) => void;
  onNsfwVerdict?: (payload: NsfwVerdictSsePayload) => void;
  onInstanceStatus?: (state: StudioInstancesResponse) => void;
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
