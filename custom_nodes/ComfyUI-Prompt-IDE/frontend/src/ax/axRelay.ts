import { newId } from "../document/model";
import type { EditCommand, Polarity } from "../document/types";
import { assetUrl } from "../http";
import {
  type AxAccessMode,
  type AxRedactionRules,
  type PromptIDEAgentAPI,
  type WorkspaceTab,
  agentMode,
  axAccessMode,
  axConnectionState,
  axPolicy,
  getCurrentAgentApi,
  setAxNsfwCatalog,
  setAxPolicy,
} from "./agentBridge";
import { parseNsfwCatalog } from "./nsfwCatalog";

export interface AxRelayOptions {
  getApi: () => PromptIDEAgentAPI | undefined;
  onAgentAction?: (method: string, ok: boolean) => void;
}

export interface AxRelayController {
  start(): void;
  stop(): void;
  scheduleStatePush(): void;
  sendPolicy(accessMode: AxAccessMode, rules: AxRedactionRules): void;
}

interface IncomingRpcMessage {
  type: "rpc";
  requestId: string;
  method: string;
  params?: Record<string, unknown>;
}

interface IncomingWelcomeMessage {
  type: "welcome";
  autoRedactPatterns?: unknown;
  redactModelTriggers?: unknown;
  nsfwCatalog?: unknown;
}

const WORKSPACE_TABS = new Set<WorkspaceTab>(["editor", "search", "assets", "history"]);
const VALID_COMMANDS = new Set<EditCommand["type"]>([
  "insert-items", "edit-raw", "set-weight", "set-enabled", "set-locked", "set-redacted",
  "remove", "move-item", "move-group", "move-block", "insert-block", "insert-group",
  "set-metadata", "split-raw-run", "replace-preset", "reset-override", "replace-entire-prompt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWorkspaceTab(value: unknown): WorkspaceTab | null {
  return typeof value === "string" && WORKSPACE_TABS.has(value as WorkspaceTab)
    ? (value as WorkspaceTab)
    : null;
}

function parsePolarity(value: unknown): Polarity | undefined {
  return value === "positive" || value === "negative" ? value : undefined;
}

function parseEditCommand(value: unknown): EditCommand | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  return VALID_COMMANDS.has(value.type as EditCommand["type"]) ? (value as EditCommand) : null;
}

function buildAxWsUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const raw = assetUrl("/prompt-ide/ax/ws");
  if (/^wss?:\/\//i.test(raw)) return raw;
  const normalizedPath = /^https?:\/\//i.test(raw) ? new URL(raw).pathname : raw;
  const path = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;
  return `${protocol}//${window.location.host}${path}`;
}

async function runRpcMethod(
  api: PromptIDEAgentAPI,
  method: string,
  params: Record<string, unknown>,
): Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string } }> {
  switch (method) {
    case "getState":
      return { ok: true, data: api.getState() };
    case "exportYaml":
      return { ok: true, data: { yaml: api.exportYaml() } };
    case "setTab": {
      const tab = parseWorkspaceTab(params.tab);
      if (!tab) return { ok: false, error: { code: "INVALID_PARAMS", message: "参数 tab 必须是有效的标签页名称。" } };
      return { ok: true, data: { changed: api.setTab(tab) } };
    }
    case "selectGroup": {
      if (typeof params.groupId !== "string" || !params.groupId) {
        return { ok: false, error: { code: "INVALID_PARAMS", message: "参数 groupId 必须是非空字符串。" } };
      }
      if (params.polarity !== undefined && !parsePolarity(params.polarity)) {
        return { ok: false, error: { code: "INVALID_PARAMS", message: "参数 polarity 必须是 positive 或 negative。" } };
      }
      const ok = api.selectGroup(params.groupId, parsePolarity(params.polarity));
      if (!ok) {
        return {
          ok: true,
          data: { ok: false, reason: { code: "TARGET_MISSING", message: `未找到分组 ${params.groupId}。` } },
        };
      }
      return { ok: true, data: { ok: true } };
    }
    case "dispatch": {
      const command = parseEditCommand(params.command);
      if (!command) return { ok: false, error: { code: "INVALID_PARAMS", message: "参数 command 无效。" } };
      return { ok: true, data: api.dispatch(command) };
    }
    case "undo":
      return { ok: true, data: api.undo() };
    case "redo":
      return { ok: true, data: api.redo() };
    case "save":
      return { ok: true, data: await api.save() };
    case "importYaml": {
      if (typeof params.yaml !== "string") {
        return { ok: false, error: { code: "INVALID_PARAMS", message: "参数 yaml 必须是字符串。" } };
      }
      if (params.mode !== undefined && params.mode !== "replace" && params.mode !== "new") {
        return { ok: false, error: { code: "INVALID_PARAMS", message: "参数 mode 必须是 replace 或 new。" } };
      }
      return {
        ok: true,
        data: api.importYaml(params.yaml, params.mode === "new" ? "new" : "replace"),
      };
    }
    default:
      return { ok: false, error: { code: "UNKNOWN_METHOD", message: `未知 AX RPC 方法：${method}` } };
  }
}

function canUseBrowserWebSocket(): boolean {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return false;
  const protocol = window.location?.protocol ?? "";
  return Boolean(window.location?.host && (protocol === "http:" || protocol === "https:"));
}

export function createAxRelay(options: AxRelayOptions): AxRelayController {
  const sessionId = newId();
  let socket: WebSocket | null = null;
  let running = false;
  let welcomed = false;
  let localPolicySeq = 0;
  let retryMs = 1000;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;

  function clearTimers() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pushTimer !== null) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
  }

  function sendJson(payload: Record<string, unknown>) {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }

  function sendState() {
    if (!running || !welcomed) return;
    const api = options.getApi();
    if (!api) return;
    sendJson({ type: "state-update", sessionId, state: api.getState() });
  }

  function scheduleReconnect() {
    if (!running || reconnectTimer !== null) return;
    const delay = retryMs;
    retryMs = Math.min(8000, retryMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (running) connect();
    }, delay);
  }

  function connect() {
    if (!running || !canUseBrowserWebSocket()) return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;

    axConnectionState.value = "connecting";
    welcomed = false;
    const ws = new WebSocket(buildAxWsUrl());
    socket = ws;

    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      retryMs = 1000;
      welcomed = false;
    });

    ws.addEventListener("message", (event) => {
      if (socket !== ws || typeof event.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;
      const msg = parsed as Partial<IncomingWelcomeMessage> | Partial<IncomingRpcMessage>;

      if (msg.type === "welcome") {
        setAxNsfwCatalog(parseNsfwCatalog(msg.nsfwCatalog));
        const welcomeSeq = localPolicySeq;
        if (welcomeSeq === 0) {
          const patterns = Array.isArray(msg.autoRedactPatterns)
            ? msg.autoRedactPatterns.filter((item): item is string => typeof item === "string")
            : [];
          setAxPolicy({ patterns, redactModelTriggers: Boolean(msg.redactModelTriggers) });
        }
        welcomed = true;
        axConnectionState.value = "connected";
        const api = options.getApi();
        sendJson({
          type: "hello",
          sessionId,
          accessMode: axAccessMode.value,
          state: api?.getState() ?? null,
        });
        if (welcomeSeq > 0) {
          sendJson({
            type: "set-policy",
            sessionId,
            accessMode: axAccessMode.value,
            patterns: axPolicy.value.patterns,
            redactModelTriggers: axPolicy.value.redactModelTriggers,
          });
        }
        return;
      }

      if (msg.type === "rpc" && typeof msg.requestId === "string" && typeof msg.method === "string") {
        const api = options.getApi();
        if (!api) {
          sendJson({
            type: "rpc-result",
            requestId: msg.requestId,
            ok: false,
            error: { code: "NO_ACTIVE_STORE", message: "编辑器会话尚未就绪。" },
          });
          return;
        }
        const rpcParams = isRecord(msg.params) ? msg.params : {};
        void runRpcMethod(api, msg.method, rpcParams).then((outcome) => {
          sendJson({ type: "rpc-result", requestId: msg.requestId, ...outcome });
          if (msg.method && msg.method !== "getState" && msg.method !== "exportYaml") {
            const payloadOk = outcome.ok && (!(isRecord(outcome.data) && "ok" in outcome.data)
              || Boolean(outcome.data.ok));
            options.onAgentAction?.(msg.method, payloadOk);
            sendState();
          }
        }).catch((err) => {
          sendJson({
            type: "rpc-result",
            requestId: msg.requestId,
            ok: false,
            error: { code: "RPC_FAILED", message: err instanceof Error ? err.message : String(err) },
          });
        });
      }
    });

    const handleDisconnect = () => {
      if (socket !== ws) return;
      socket = null;
      welcomed = false;
      axConnectionState.value = "disconnected";
      scheduleReconnect();
    };
    ws.addEventListener("close", handleDisconnect);
    ws.addEventListener("error", (event) => {
      console.warn("[PromptIDE] AX WebSocket error:", event);
      if (socket === ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      } else {
        handleDisconnect();
      }
    });
  }

  return {
    start() {
      if (running) return;
      running = true;
      connect();
    },
    stop() {
      running = false;
      welcomed = false;
      localPolicySeq = 0;
      clearTimers();
      if (socket?.readyState === WebSocket.OPEN && axAccessMode.value === "off") {
        socket.send(JSON.stringify({ type: "set-policy", sessionId, accessMode: "off" }));
      }
      socket?.close();
      socket = null;
      axConnectionState.value = "disconnected";
    },
    scheduleStatePush() {
      if (!running || !welcomed || socket?.readyState !== WebSocket.OPEN) return;
      if (pushTimer !== null) clearTimeout(pushTimer);
      pushTimer = setTimeout(() => {
        pushTimer = null;
        sendState();
      }, 150);
    },
    sendPolicy(accessMode: AxAccessMode, rules: AxRedactionRules) {
      if (running) localPolicySeq += 1;
      setAxPolicy(rules);
      sendJson({
        type: "set-policy",
        sessionId,
        accessMode,
        patterns: rules.patterns,
        redactModelTriggers: rules.redactModelTriggers,
      });
      if (welcomed) sendState();
    },
  };
}

export interface AxRelayListener {
  onAgentAction?: (method: string, ok: boolean) => void;
}

const listenerStack: AxRelayListener[] = [];
let sharedRelay: AxRelayController | null = null;

function ensureSharedRelay(): AxRelayController {
  if (!sharedRelay) {
    sharedRelay = createAxRelay({
      getApi: () => getCurrentAgentApi(),
      onAgentAction: (method, ok) => {
        listenerStack.at(-1)?.onAgentAction?.(method, ok);
      },
    });
  }
  return sharedRelay;
}

export function attachAxRelay(listener: AxRelayListener): () => void {
  const existing = listenerStack.indexOf(listener);
  if (existing >= 0) listenerStack.splice(existing, 1);
  listenerStack.push(listener);
  if (agentMode.value) ensureSharedRelay().start();
  return () => {
    const index = listenerStack.indexOf(listener);
    if (index >= 0) listenerStack.splice(index, 1);
    if (listenerStack.length === 0) sharedRelay?.stop();
  };
}

export function syncAxRelayMode(enabled: boolean): void {
  if (enabled && listenerStack.length > 0) {
    ensureSharedRelay().start();
  } else if (!enabled) {
    sharedRelay?.stop();
  }
}

export function scheduleAxStatePush(): void {
  sharedRelay?.scheduleStatePush();
}

export function sendAxPolicy(accessMode: AxAccessMode, rules: AxRedactionRules): void {
  ensureSharedRelay().sendPolicy(accessMode, rules);
}
