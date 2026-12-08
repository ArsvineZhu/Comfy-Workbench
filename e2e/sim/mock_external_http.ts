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
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: this.llmModels.map((id) => ({ id })) }));
      return;
    }

    if (pathname === "/v1/chat/completions" && req.method === "POST") {
      if (!this.authorizeLlm(req, res)) return;
      const bodyRaw = await readRequestBody(req);
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(bodyRaw.toString("utf8"));
      } catch {
        parsed = bodyRaw.toString("utf8");
      }
      this.llmRequests.push({
        method: "POST",
        url: pathname,
        authorization: req.headers.authorization,
        body: parsed,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-sim",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: this.llmResponseContent },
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
    const total = artifact.data.length;
    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
      const [startRaw = "", endRaw = ""] = rangeHeader.slice(6).split("-");
      const start = Number.parseInt(startRaw, 10);
      const end = endRaw ? Math.min(total - 1, Number.parseInt(endRaw, 10)) : total - 1;
      if (Number.isFinite(start) && start >= 0 && start <= end && start < total) {
        const slice = artifact.data.subarray(start, end + 1);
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
      res.end(artifact.data);
    }
  }
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks);
}
