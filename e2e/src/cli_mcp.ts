import { spawn } from "node:child_process";
import readline from "node:readline";
import { REPO_ROOT } from "./harness.ts";

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function runWorkbenchCli(
  cliBin: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    input?: string;
    timeoutMs?: number;
  },
): Promise<CliResult> {
  return await new Promise<CliResult>((resolve, reject) => {
    const child = spawn(cliBin, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out (${args.join(" ")}):\nstdout=${stdout}\nstderr=${stderr}`));
    }, options.timeoutMs ?? 20_000);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });

    if (options.input !== undefined) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

export interface JsonRpcResponse {
  jsonrpc: string;
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

export function extractToolJson<T = unknown>(resp: JsonRpcResponse): T {
  if (resp.error) {
    throw new Error(`MCP tool returned RPC error (${resp.error.code}): ${resp.error.message} data=${JSON.stringify(resp.error.data)}`);
  }
  const content = resp.result?.content;
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error(`MCP response missing content array: ${JSON.stringify(resp)}`);
  }
  const first = content[0] as { text?: string } | undefined;
  if (!first?.text) {
    throw new Error(`MCP content[0] missing text: ${JSON.stringify(first)}`);
  }
  return JSON.parse(first.text) as T;
}

export class McpHttpClient {
  private readonly url: string;
  private readonly bearer: string | null;
  private sessionId: string | null = null;
  private nextId = 1;

  constructor(url: string, bearer: string | null) {
    this.url = url;
    this.bearer = bearer;
  }

  private headers(): Record<string, string> {
    const out: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.bearer) {
      out.Authorization = `Bearer ${this.bearer}`;
    }
    if (this.sessionId) {
      out["Mcp-Session-Id"] = this.sessionId;
    }
    return out;
  }

  async postRpc(payload: Record<string, unknown>): Promise<JsonRpcResponse> {
    const resp = await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    const sid = resp.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`MCP HTTP ${resp.status}: ${text}`);
    }
    const contentType = resp.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const dataLines = text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.length > 0);
      const lastLine = dataLines.at(-1);
      if (!lastLine) {
        throw new Error(`Empty MCP SSE payload: ${text}`);
      }
      return JSON.parse(lastLine) as JsonRpcResponse;
    }
    return JSON.parse(text) as JsonRpcResponse;
  }

  async initialize(): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const init = await this.postRpc({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "e2e-mcp-http", version: "1.0.0" },
      },
    });
    await fetch(this.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    return init;
  }

  async listTools(): Promise<Array<{ name: string; description?: string }>> {
    const id = this.nextId++;
    const resp = await this.postRpc({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
    const tools = resp.result?.tools;
    return Array.isArray(tools) ? (tools as Array<{ name: string; description?: string }>) : [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return await this.postRpc({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
  }
}

export class McpStdioClient {
  private readonly child;
  private readonly pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>();
  private readonly rl: readline.Interface;
  private nextId = 1;
  private stderrBuf = "";

  constructor(cliBin: string, args: string[], env: NodeJS.ProcessEnv) {
    this.child = spawn(cliBin, args, {
      cwd: REPO_ROOT,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf += chunk.toString("utf-8");
    });
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcResponse;
        if (typeof msg.id === "number") {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      } catch {
        // Ignore non-JSON tracing lines on stdout if any.
      }
    });
    this.child.once("exit", (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`MCP stdio exited early (${code}). stderr=${this.stderrBuf}`));
      }
      this.pending.clear();
    });
  }

  private async request(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return await new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP stdio timeout on ${method}. stderr=${this.stderrBuf}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (resp) => {
          clearTimeout(timer);
          resolve(resp);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(line);
    });
  }

  async initialize(): Promise<JsonRpcResponse> {
    const init = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "e2e-mcp-stdio", version: "1.0.0" },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return init;
  }

  async listTools(): Promise<Array<{ name: string }>> {
    const resp = await this.request("tools/list", {});
    const tools = resp.result?.tools;
    return Array.isArray(tools) ? (tools as Array<{ name: string }>) : [];
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    return await this.request("tools/call", { name, arguments: args });
  }

  async close(): Promise<void> {
    this.rl.close();
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 2_000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
