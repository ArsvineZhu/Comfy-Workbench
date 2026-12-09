import http from "node:http";
import { sha256Hex } from "./png.ts";

export interface MockModelArtifact {
  path: string;
  data: Buffer;
  sha256: string;
  bytes: number;
}

export interface MockLlmRequestLog {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

export class MockExternalHttpServer {
  private server: http.Server | null = null;
  private port = 0;
  private readonly artifacts = new Map<string, MockModelArtifact>();
  public readonly llmRequests: MockLlmRequestLog[] = [];
  public expectedLlmApiKey: string | null = null;
  public llmModels: string[] = ["gpt-sim-1"];
  public llmResponseContent = JSON.stringify({
    positive: ["1girl", "solo", "blue_eyes", "school_uniform"],
    negative: ["lowres", "bad_anatomy"],
  });
  public llmInvalidJson = false;
  public llmErrorStatus: number | null = null;
  public modelCorruptSha = false;
  public modelTransient500Count = 0;

  registerModelArtifact(urlPath: string, data: Buffer): MockModelArtifact {
    const cleanPath = urlPath.startsWith("/") ? urlPath : `/${urlPath}`;
    const artifact: MockModelArtifact = {
      path: cleanPath,
      data,
      sha256: sha256Hex(data),
      bytes: data.length,
    };
    this.artifacts.set(cleanPath, artifact);
    return artifact;
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl;
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("MockExternalHttpServer failed to bind an ephemeral port");
    }
    this.server = server;
    this.port = addr.port;
    return this.baseUrl;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url ?? "/", this.baseUrl);
    const pathname = reqUrl.pathname;

    const artifact = this.artifacts.get(pathname);
    if (artifact) {
      this.serveArtifact(req, res, artifact);
      return;
    }

    if (pathname === "/v1/models" && req.method === "GET") {
      if (!this.authorizeLlm(req, res)) return;
      this.llmRequests.push({
        method: "GET",
        url: pathname,
        authorization: req.headers.authorization,
        body: null,
      });
      if (this.llmErrorStatus !== null) {
        res.writeHead(this.llmErrorStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Simulated LLM HTTP ${this.llmErrorStatus}` } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: this.llmModels.map((id) => ({ id })) }));
      return;
    }

    if (pathname === "/v1/chat/completions" && req.method === "POST") {
      if (!this.authorizeLlm(req, res)) return;
      const bodyRaw = await readRequestBody(req);
      let parsed: unknown = null;
      let validJson = true;
      try {
        parsed = JSON.parse(bodyRaw.toString("utf8"));
      } catch {
        validJson = false;
        parsed = bodyRaw.toString("utf8");
      }
      this.llmRequests.push({
        method: "POST",
        url: pathname,
        authorization: req.headers.authorization,
        body: parsed,
      });

      if (!validJson || !isValidChatCompletionBody(parsed)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Invalid chat completion request: require non-empty 'model' and 'messages'",
            },
          }),
        );
        return;
      }

      if (this.llmErrorStatus !== null) {
        res.writeHead(this.llmErrorStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Simulated LLM HTTP ${this.llmErrorStatus}` } }));
        return;
      }

      const content = this.llmInvalidJson ? "not-valid-json {{{" : this.llmResponseContent;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-sim",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `Not found: ${pathname}` }));
  }

  private authorizeLlm(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!this.expectedLlmApiKey) return true;
    const expected = `Bearer ${this.expectedLlmApiKey}`;
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid Bearer key" }));
      return false;
    }
    return true;
  }

  private serveArtifact(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    artifact: MockModelArtifact,
  ): void {
    if (req.method !== "HEAD" && this.modelTransient500Count > 0) {
      this.modelTransient500Count -= 1;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Simulated transient model download failure" }));
      return;
    }

    let payload = artifact.data;
    if (this.modelCorruptSha && payload.length > 0) {
      payload = Buffer.from(payload);
      const lastIdx = payload.length - 1;
      payload[lastIdx] = (payload[lastIdx] ?? 0) ^ 0xff;
    }

    const total = payload.length;
    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === "string") {
      const parsedRange = parseByteRange(rangeHeader, total);
      if (parsedRange === "invalid") {
        res.writeHead(416, {
          "content-range": `bytes */${total}`,
          "content-length": "0",
        });
        res.end();
        return;
      }
      if (parsedRange !== null) {
        const { start, end } = parsedRange;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          "content-type": "application/octet-stream",
          "content-length": String(slice.length),
          "content-range": `bytes ${start}-${end}/${total}`,
          "accept-ranges": "bytes",
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(slice);
        }
        return;
      }
    }

    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(total),
      "accept-ranges": "bytes",
    });
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(payload);
    }
  }
}

function isValidChatCompletionBody(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const rec = body as Record<string, unknown>;
  if (typeof rec.model !== "string" || !rec.model.trim()) return false;
  if (!Array.isArray(rec.messages) || rec.messages.length === 0) return false;
  return true;
}

function parseByteRange(
  header: string,
  total: number,
): { start: number; end: number } | "invalid" | null {
  if (!header.startsWith("bytes=")) return "invalid";
  const spec = header.slice(6).trim();
  if (!spec || spec.includes(",")) return "invalid";
  const dashIdx = spec.indexOf("-");
  if (dashIdx < 0) return "invalid";
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();

  if (total === 0) return "invalid";
  if (!startRaw && !endRaw) return "invalid";

  if (!startRaw) {
    if (!/^\d+$/.test(endRaw)) return "invalid";
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, total - suffix);
    return { start, end: total - 1 };
  }

  if (!/^\d+$/.test(startRaw)) return "invalid";
  const start = Number.parseInt(startRaw, 10);
  if (!Number.isFinite(start) || start < 0 || start >= total) return "invalid";

  if (!endRaw) {
    return { start, end: total - 1 };
  }

  if (!/^\d+$/.test(endRaw)) return "invalid";
  const parsedEnd = Number.parseInt(endRaw, 10);
  if (!Number.isFinite(parsedEnd) || parsedEnd < start) return "invalid";
  return { start, end: Math.min(total - 1, parsedEnd) };
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}
