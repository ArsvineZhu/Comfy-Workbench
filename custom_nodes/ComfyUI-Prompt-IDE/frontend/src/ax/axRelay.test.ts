import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PromptIDEAgentAPI } from "./agentBridge";
import { createAxRelay } from "./axRelay";

type WsListener = (event: { data?: string }) => void;

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, WsListener[]>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: WsListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.emit("close", {});
  }

  emit(type: string, event: { data?: string }): void {
    if (type === "open") this.readyState = MockWebSocket.OPEN;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function makeStubApi(selectGroupResult: boolean): PromptIDEAgentAPI {
  return {
    describe: () => ({
      name: "PromptIDE",
      version: "1",
      agentMode: true,
      accessMode: "restricted",
      imageAccess: false,
      tabs: ["editor", "search", "assets", "history"],
      shortcuts: {},
      capabilities: [],
    }),
    getState: () => null,
    setAgentMode: () => true,
    setTab: () => true,
    selectGroup: () => selectGroupResult,
    dispatch: () => ({ ok: false, reason: { code: "INVALID_DOCUMENT", message: "stub", targets: [] } }),
    undo: () => ({ ok: true, changed: false }),
    redo: () => ({ ok: true, changed: false }),
    save: async () => ({ ok: false, error: { code: "BUSY", message: "stub", retryable: false } }),
    exportYaml: () => null,
    importYaml: () => ({ ok: false, error: "stub" }),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("axRelay", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      location: { protocol: "http:", host: "127.0.0.1:8188" },
    });
    vi.stubGlobal("WebSocket", MockWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("validates RPC parameters and surfaces TARGET_MISSING when selectGroup fails", async () => {
    const controller = createAxRelay({ getApi: () => makeStubApi(false) });
    controller.start();
    const ws = MockWebSocket.instances[0]!;
    ws.emit("open", {});
    ws.emit("message", { data: JSON.stringify({ type: "welcome" }) });

    ws.emit("message", {
      data: JSON.stringify({ type: "rpc", requestId: "req-bad-tab", method: "setTab", params: { tab: "bogus" } }),
    });
    ws.emit("message", {
      data: JSON.stringify({ type: "rpc", requestId: "req-missing-group", method: "selectGroup", params: { groupId: "missing" } }),
    });
    ws.emit("message", {
      data: JSON.stringify({ type: "rpc", requestId: "req-unknown", method: "nonexistent", params: {} }),
    });
    await flushMicrotasks();

    const results = ws.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((msg) => msg.type === "rpc-result");
    expect(results).toEqual([
      {
        type: "rpc-result",
        requestId: "req-bad-tab",
        ok: false,
        error: { code: "INVALID_PARAMS", message: "参数 tab 必须是有效的标签页名称。" },
      },
      {
        type: "rpc-result",
        requestId: "req-missing-group",
        ok: true,
        data: { ok: false, reason: { code: "TARGET_MISSING", message: "未找到分组 missing。" } },
      },
      {
        type: "rpc-result",
        requestId: "req-unknown",
        ok: false,
        error: { code: "UNKNOWN_METHOD", message: "未知 AX RPC 方法：nonexistent" },
      },
    ]);
    controller.stop();
  });

  test("schedules only one reconnect attempt when error and close both fire", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createAxRelay({ getApi: () => makeStubApi(true) });
    controller.start();
    expect(MockWebSocket.instances).toHaveLength(1);

    const ws = MockWebSocket.instances[0]!;
    ws.emit("error", {});
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1000);
    expect(MockWebSocket.instances).toHaveLength(2);
    controller.stop();
  });
});
