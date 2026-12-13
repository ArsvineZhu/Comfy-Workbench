import { type DomainEvent, type TaggedEvent, isTaggedEvent } from "@comfy-workbench/protocol";
import { WorkbenchHttpError, parseHttpError } from "./errors";
import { type QueryParams, type ResolvedAuthContext, buildRequestUrl, createTraceId } from "./transport";

export type DomainEventByType<K extends DomainEvent["type"]> = Extract<DomainEvent, { type: K }>;

export interface WorkbenchEventStreamOptions {
  resolveAuth: () => Promise<ResolvedAuthContext>;
  path?: string;
  query?: QueryParams;
  lastEventId?: string;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  backoffFactor?: number;
  jitterRatio?: number;
  maxRetries?: number;
  onEvent?: (tagged: TaggedEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
  onError?: (error: unknown) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface ParsedSseFrame {
  id?: string;
  event?: string;
  data: string;
  retryMs?: number;
}

class SseFrameParser {
  private buffer = "";
  private eventName = "";
  private eventId: string | undefined;
  private dataLines: string[] = [];
  private retryMs: number | undefined;

  feed(chunk: string, onFrame: (frame: ParsedSseFrame) => void): void {
    this.buffer += chunk;
    let start = 0;
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (ch !== "\n" && ch !== "\r") {
        continue;
      }
      const line = this.buffer.slice(start, i);
      if (ch === "\r") {
        if (i + 1 >= this.buffer.length) {
          this.buffer = this.buffer.slice(start);
          return;
        }
        if (this.buffer[i + 1] === "\n") {
          i += 1;
        }
      }
      start = i + 1;
      this.processLine(line, onFrame);
    }
    this.buffer = this.buffer.slice(start);
  }

  private processLine(line: string, onFrame: (frame: ParsedSseFrame) => void): void {
    if (line === "") {
      this.dispatch(onFrame);
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    switch (field) {
      case "data":
        this.dataLines.push(value);
        break;
      case "event":
        this.eventName = value;
        break;
      case "id":
        if (!value.includes("\0")) {
          this.eventId = value;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          this.retryMs = Number.parseInt(value, 10);
        }
        break;
      default:
        break;
    }
  }

  private dispatch(onFrame: (frame: ParsedSseFrame) => void): void {
    const hasData = this.dataLines.length > 0;
    const retryMs = this.retryMs;
    const id = this.eventId;
    const event = this.eventName || undefined;
    const data = this.dataLines.join("\n");
    this.eventName = "";
    this.dataLines = [];
    this.retryMs = undefined;
    if (hasData || retryMs !== undefined) {
      onFrame({
        ...(id !== undefined ? { id } : {}),
        ...(event !== undefined ? { event } : {}),
        data,
        ...(retryMs !== undefined ? { retryMs } : {}),
      });
    }
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isNonRetryableAuthError(error: unknown): boolean {
  return (
    error instanceof WorkbenchHttpError &&
    (error.status === 401 || error.status === 403)
  );
}

export class WorkbenchEventStream {
  private readonly options: WorkbenchEventStreamOptions;
  private readonly listeners = new Set<(tagged: TaggedEvent) => void>();
  private readonly connectionListeners = new Set<(connected: boolean) => void>();
  private readonly errorListeners = new Set<(error: unknown) => void>();
  private controller: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private connected = false;
  private currentLastEventId: string | undefined;
  private serverRetryMs: number | undefined;

  constructor(options: WorkbenchEventStreamOptions) {
    this.options = options;
    this.currentLastEventId = options.lastEventId;
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
    if (options.onConnectionChange) {
      this.connectionListeners.add(options.onConnectionChange);
    }
    if (options.onError) {
      this.errorListeners.add(options.onError);
    }
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get lastEventId(): string | undefined {
    return this.currentLastEventId;
  }

  subscribe(listener: (tagged: TaggedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  on<K extends DomainEvent["type"]>(
    type: K,
    listener: (event: DomainEventByType<K>, envelope: TaggedEvent) => void,
  ): () => void {
    return this.subscribe((tagged) => {
      if (tagged.event.type === type) {
        listener(tagged.event as DomainEventByType<K>, tagged);
      }
    });
  }

  onConnectionChange(listener: (connected: boolean) => void): () => void {
    this.connectionListeners.add(listener);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  onError(listener: (error: unknown) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  start(): void {
    if (this.controller) {
      return;
    }
    const controller = new AbortController();
    this.controller = controller;
    this.loopPromise = this.runLoop(controller.signal).finally(() => {
      if (this.controller === controller) {
        this.controller = null;
        this.loopPromise = null;
      }
      this.setConnected(false);
    });
  }

  close(): void {
    const controller = this.controller;
    this.controller = null;
    controller?.abort();
    this.setConnected(false);
  }

  async waitForClose(): Promise<void> {
    await this.loopPromise;
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) {
      return;
    }
    this.connected = next;
    for (const listener of this.connectionListeners) {
      listener(next);
    }
  }

  private emitError(error: unknown): void {
    for (const listener of this.errorListeners) {
      listener(error);
    }
  }

  private handleFrame(frame: ParsedSseFrame): boolean {
    if (frame.retryMs !== undefined) {
      this.serverRetryMs = frame.retryMs;
    }
    if (frame.id !== undefined) {
      this.currentLastEventId = frame.id;
    }
    if (!frame.data) {
      return false;
    }
    try {
      const parsed: unknown = JSON.parse(frame.data);
      if (!isTaggedEvent(parsed)) {
        return false;
      }
      if (frame.id === undefined) {
        this.currentLastEventId = String(parsed.id);
      }
      for (const listener of this.listeners) {
        listener(parsed);
      }
      return true;
    } catch (error) {
      this.emitError(error);
      return false;
    }
  }

  private computeBackoffMs(attempt: number): number {
    const base = this.serverRetryMs ?? this.options.initialReconnectMs ?? 500;
    const factor = this.options.backoffFactor ?? 2;
    const maxMs = this.options.maxReconnectMs ?? 15_000;
    const jitter = this.options.jitterRatio ?? 0.2;
    const raw = Math.min(maxMs, base * factor ** Math.max(0, attempt - 1));
    if (jitter <= 0) {
      return raw;
    }
    const spread = raw * jitter;
    return Math.max(0, Math.round(raw + (Math.random() * 2 - 1) * spread));
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    const sleep = this.options.sleep ?? abortableSleep;
    let attempt = 0;

    while (!signal.aborted) {
      try {
        const receivedEvent = await this.connectOnce(signal);
        if (receivedEvent) {
          attempt = 0;
        }
      } catch (error) {
        this.setConnected(false);
        if (signal.aborted) {
          return;
        }
        this.emitError(error);
        if (isNonRetryableAuthError(error)) {
          return;
        }
        attempt += 1;
        if (this.options.maxRetries !== undefined && attempt > this.options.maxRetries) {
          return;
        }
        await sleep(this.computeBackoffMs(attempt), signal);
        continue;
      }

      this.setConnected(false);
      if (signal.aborted) {
        return;
      }
      attempt += 1;
      if (this.options.maxRetries !== undefined && attempt > this.options.maxRetries) {
        return;
      }
      await sleep(this.computeBackoffMs(attempt), signal);
    }
  }

  private async connectOnce(signal: AbortSignal): Promise<boolean> {
    const ctx = await this.options.resolveAuth();
    const headers = new Headers(ctx.defaultHeaders);
    headers.set("Accept", "text/event-stream");
    headers.set("Cache-Control", "no-cache");
    const requestTraceId = headers.get("x-trace-id")?.trim() || createTraceId();
    headers.set("x-trace-id", requestTraceId);
    if (ctx.token) {
      headers.set("Authorization", `Bearer ${ctx.token}`);
    }
    if (this.currentLastEventId) {
      headers.set("Last-Event-ID", this.currentLastEventId);
    }

    const url = buildRequestUrl(ctx.baseUrl, this.options.path ?? "/api/events", this.options.query);
    const response = await ctx.fetchImpl(url, {
      method: "GET",
      headers,
      credentials: ctx.credentials,
      cache: "no-store",
      signal,
    });

    const responseTraceId = response.headers.get("x-trace-id")?.trim() || requestTraceId;
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw parseHttpError(response.status, bodyText, responseTraceId);
    }
    if (!response.body) {
      throw new WorkbenchHttpError("Event stream response had no body", {
        code: "UPSTREAM_ERROR",
        status: response.status,
        retryable: true,
        traceId: responseTraceId,
      });
    }

    this.setConnected(true);
    const parser = new SseFrameParser();
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let receivedEvent = false;
    const onFrame = (frame: ParsedSseFrame) => {
      if (this.handleFrame(frame)) {
        receivedEvent = true;
      }
    };
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          parser.feed(decoder.decode(value, { stream: true }), onFrame);
        }
      }
      const trailing = decoder.decode();
      if (trailing) {
        parser.feed(trailing, onFrame);
      }
    } finally {
      reader.releaseLock();
    }
    return receivedEvent;
  }
}
