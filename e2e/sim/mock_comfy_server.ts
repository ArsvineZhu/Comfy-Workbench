import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { makeSyntheticPng } from "./png.ts";

export type MockComfyMode = "normal" | "serverAssignedPromptId" | "slowCancellable" | "error";

export interface RecordedPromptSubmission {
  effectivePromptId: string;
  requestedPromptId: string | null;
  clientId: string | null;
  prompt: Record<string, unknown>;
}

interface HistoryEntry {
  prompt: [number, string, Record<string, unknown>];
  outputs: Record<string, { images: Array<{ filename: string; subfolder: string; type: string }> }>;
  status: { status_str: string; completed: boolean };
}

export class MockComfyServer {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly sockets = new Set<WebSocket>();
  private port = 0;
  private promptCounter = 0;
  private runningPromptIds = new Set<string>();
  private interruptedPromptIds = new Set<string>();
  private readonly historyMap = new Map<string, HistoryEntry>();
  private readonly outputFiles = new Map<string, Buffer>();
  private readonly inputFiles = new Map<string, Buffer>();

  public online = true;
  public mode: MockComfyMode = "normal";
  public slowDelayMs = 8_000;
  public readonly submissions: RecordedPromptSubmission[] = [];
  public readonly checkpoints = [
    "waiIllustriousSDXL_v170.safetensors",
    "noobai-xl-vpred-v1.0.safetensors",
    "sim-ckpt-extra.safetensors",
  ];
  public readonly loras = [
    "si_illustrious_v1.safetensors",
    "CunnystyleV9.2.safetensors",
    "alice-lora.safetensors",
  ];

  async start(): Promise<string> {
    if (this.httpServer) return this.baseUrl;
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    const wss = new WebSocketServer({ noServer: true });
    wss.on("connection", (ws) => {
      this.sockets.add(ws);
      ws.on("close", () => this.sockets.delete(ws));
    });
    server.on("upgrade", (req, socket, head) => {
      if (!this.online) {
        socket.destroy();
        return;
      }
      const reqUrl = new URL(req.url ?? "/", this.baseUrl);
      if (reqUrl.pathname === "/ws") {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      } else {
        socket.destroy();
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("MockComfyServer failed to bind ephemeral port");
    }
    this.httpServer = server;
    this.wss = wss;
    this.port = addr.port;
    return this.baseUrl;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get serverPort(): number {
    return this.port;
  }

  hasInputFile(filename: string): boolean {
    return this.inputFiles.has(filename);
  }

  seedRemoteOutput(filename: string, pngBytes: Buffer): void {
    this.outputFiles.set(filename, pngBytes);
    const id = `seed-${this.historyMap.size + 1}`;
    this.historyMap.set(id, {
      prompt: [0, id, {}],
      outputs: { "77": { images: [{ filename, subfolder: "", type: "output" }] } },
      status: { status_str: "success", completed: true },
    });
  }

  async stop(): Promise<void> {
    for (const ws of this.sockets) {
      ws.close();
    }
    this.sockets.clear();
    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss?.close(() => resolve());
      });
      this.wss = null;
    }
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.online) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "ComfyUI simulator offline" }));
      return;
    }
    const url = new URL(req.url ?? "/", this.baseUrl);
    const pathname = url.pathname;

    if (pathname === "/system_stats" && req.method === "GET") {
      json(res, 200, {
        system: { os: "posix", comfyui_version: "0.47.3", python_version: "3.13.0" },
        devices: [
          {
            name: "NVIDIA L4 (Sim)",
            type: "cuda",
            index: 0,
            vram_total: 24 * 1024 ** 3,
            vram_free: 20 * 1024 ** 3,
          },
        ],
      });
      return;
    }

    if (pathname === "/object_info" && req.method === "GET") {
      json(res, 200, {
        CheckpointLoaderSimple: {
          input: { required: { ckpt_name: [this.checkpoints] } },
        },
        LoraLoader: {
          input: { required: { lora_name: [this.loras] } },
        },
        LoraLoaderModelOnly: {
          input: { required: { lora_name: [this.loras] } },
        },
        KSampler: {
          input: {
            required: {
              sampler_name: [["euler", "euler_ancestral", "dpmpp_2m"]],
              scheduler: [["normal", "karras", "sgm_uniform"]],
            },
          },
        },
      });
      return;
    }

    if (pathname === "/queue" && req.method === "GET") {
      json(res, 200, {
        queue_running: [...this.runningPromptIds].map((id, i) => [i + 1, id, {}]),
        queue_pending: [],
      });
      return;
    }

    if (pathname === "/queue" && req.method === "POST") {
      const raw = await readBody(req);
      const parsed = safeJsonObject(raw);
      const delIds = Array.isArray(parsed.delete) ? parsed.delete : [];
      for (const item of delIds) {
        if (typeof item === "string") {
          this.runningPromptIds.delete(item);
          this.interruptedPromptIds.add(item);
        }
      }
      json(res, 200, { ok: true });
      return;
    }

    if (pathname === "/interrupt" && req.method === "POST") {
      for (const id of this.runningPromptIds) {
        this.interruptedPromptIds.add(id);
        this.broadcastJson({ type: "execution_interrupted", data: { prompt_id: id } });
      }
      this.runningPromptIds.clear();
      json(res, 200, { ok: true });
      return;
    }

    if (pathname === "/prompt" && req.method === "POST") {
      const raw = await readBody(req);
      const body = safeJsonObject(raw);
      const requestedId = typeof body.prompt_id === "string" && body.prompt_id ? body.prompt_id : null;
      const clientId = typeof body.client_id === "string" ? body.client_id : null;
      const prompt = isRecord(body.prompt) ? body.prompt : {};
      this.promptCounter += 1;
      const effectivePromptId =
        this.mode === "serverAssignedPromptId"
          ? `srv-${crypto.randomUUID().slice(0, 8)}`
          : requestedId ?? crypto.randomUUID();

      this.submissions.push({
        effectivePromptId,
        requestedPromptId: requestedId,
        clientId,
        prompt,
      });
      this.runningPromptIds.add(effectivePromptId);
      json(res, 200, {
        prompt_id: effectivePromptId,
        number: this.promptCounter,
        node_errors: {},
      });
      this.driveExecution(effectivePromptId, prompt, this.mode);
      return;
    }

    if (pathname === "/history" && req.method === "GET") {
      const obj: Record<string, HistoryEntry> = {};
      for (const [k, v] of this.historyMap.entries()) {
        obj[k] = v;
      }
      json(res, 200, obj);
      return;
    }

    if (pathname.startsWith("/history/") && req.method === "GET") {
      const id = decodeURIComponent(pathname.slice("/history/".length));
      const entry = this.historyMap.get(id);
      json(res, 200, entry ? { [id]: entry } : {});
      return;
    }

    if (pathname === "/upload/image" && req.method === "POST") {
      const contentType = req.headers["content-type"] ?? "";
      const body = await readBody(req);
      const uploaded = parseMultipartImage(contentType, body);
      if (!uploaded) {
        json(res, 400, { error: "Missing multipart image part" });
        return;
      }
      this.inputFiles.set(uploaded.filename, uploaded.bytes);
      json(res, 200, { name: uploaded.filename, subfolder: "", type: "input" });
      return;
    }

    if (pathname === "/view" && req.method === "GET") {
      const filename = url.searchParams.get("filename") ?? "";
      const type = url.searchParams.get("type") ?? "output";
      const store = type === "input" ? this.inputFiles : this.outputFiles;
      const bytes = store.get(filename);
      if (!bytes) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": String(bytes.length),
      });
      res.end(bytes);
      return;
    }

    json(res, 404, { error: `Unknown ComfyUI route: ${pathname}` });
  }

  private driveExecution(promptId: string, prompt: Record<string, unknown>, mode: MockComfyMode): void {
    const num = this.promptCounter;
    setTimeout(() => {
      if (this.interruptedPromptIds.has(promptId) || !this.online) return;
      if (mode === "error") {
        this.runningPromptIds.delete(promptId);
        this.broadcastJson({
          type: "execution_error",
          data: {
            prompt_id: promptId,
            node_id: "3",
            exception_message: "Simulated ComfyUI execution error",
          },
        });
        return;
      }

      this.broadcastJson({ type: "progress", data: { prompt_id: promptId, node: "3", value: 1, max: 4 } });
      this.broadcastBinaryPreview(promptId, "3", makeSyntheticPng({ width: 48, height: 48, rgba: [110, 175, 240, 255] }));

      const finishMs = mode === "slowCancellable" ? this.slowDelayMs : 70;
      setTimeout(() => {
        if (this.interruptedPromptIds.has(promptId) || !this.online) return;
        this.broadcastJson({ type: "progress", data: { prompt_id: promptId, node: "3", value: 4, max: 4 } });

        const batchCount = extractBatchSizeFromPrompt(prompt);
        const tag = promptId.slice(0, 8);
        const promptChunk = JSON.stringify(prompt);
        const baseRefs: Array<{ filename: string; subfolder: string; type: string }> = [];
        const finalRefs: Array<{ filename: string; subfolder: string; type: string }> = [];
        for (let idx = 0; idx < batchCount; idx += 1) {
          const baseName = batchCount === 1 ? `sim_base_${num}_${tag}.png` : `sim_base_${num}_${idx + 1}_${tag}.png`;
          const finalName = batchCount === 1 ? `sim_final_${num}_${tag}.png` : `sim_final_${num}_${idx + 1}_${tag}.png`;
          const basePng = makeSyntheticPng({
            width: 64,
            height: 64,
            rgba: [(90 + idx * 35) % 250, 140, 210, 255],
            textChunks: { prompt: promptChunk },
          });
          const finalPng = makeSyntheticPng({
            width: 96,
            height: 96,
            rgba: [180, (120 + idx * 40) % 250, 230, 255],
            textChunks: { prompt: promptChunk },
          });
          this.outputFiles.set(baseName, basePng);
          this.outputFiles.set(finalName, finalPng);
          baseRefs.push({ filename: baseName, subfolder: "", type: "output" });
          finalRefs.push({ filename: finalName, subfolder: "", type: "output" });
        }

        const entry: HistoryEntry = {
          prompt: [num, promptId, prompt],
          outputs: {
            "75": { images: baseRefs },
            "77": { images: finalRefs },
          },
          status: { status_str: "success", completed: true },
        };
        this.historyMap.set(promptId, entry);
        this.runningPromptIds.delete(promptId);

        this.broadcastJson({
          type: "executed",
          data: {
            prompt_id: promptId,
            node: "75",
            output: { images: baseRefs },
          },
        });
        this.broadcastJson({
          type: "executed",
          data: {
            prompt_id: promptId,
            node: "77",
            output: { images: finalRefs },
          },
        });
        this.broadcastJson({ type: "execution_success", data: { prompt_id: promptId } });
      }, finishMs);
    }, 35);
  }

  private broadcastJson(payload: unknown): void {
    const encoded = JSON.stringify(payload);
    for (const ws of this.sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  private broadcastBinaryPreview(promptId: string, nodeId: string, pngBytes: Buffer): void {
    const meta = Buffer.from(
      JSON.stringify({ prompt_id: promptId, node_id: nodeId, image_type: "image/png" }),
      "utf8",
    );
    const header = Buffer.alloc(8);
    header.writeUInt32BE(4, 0);
    header.writeUInt32BE(meta.length, 4);
    const frame = Buffer.concat([header, meta, pngBytes]);
    for (const ws of this.sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(frame, { binary: true });
      }
    }
  }
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  }
  return Buffer.concat(chunks);
}

function safeJsonObject(buf: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function extractBatchSizeFromPrompt(prompt: Record<string, unknown>): number {
  for (const rawNode of Object.values(prompt)) {
    if (!isRecord(rawNode)) continue;
    const inputs = rawNode.inputs;
    if (!isRecord(inputs)) continue;
    const rawBatch = inputs.batch_size;
    if (typeof rawBatch === "number" && Number.isFinite(rawBatch) && rawBatch >= 1) {
      return Math.min(16, Math.floor(rawBatch));
    }
  }
  return 1;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function parseMultipartImage(
  contentType: string,
  body: Buffer,
): { filename: string; bytes: Buffer } | null {
  const boundaryMatch = /boundary=([^\s;]+)/i.exec(contentType);
  if (!boundaryMatch?.[1]) return null;
  const boundary = boundaryMatch[1].replace(/^"|"$/g, "");
  const sep = Buffer.from(`--${boundary}`);
  let pos = body.indexOf(sep);
  while (pos >= 0) {
    const partStart = pos + sep.length;
    if (body.subarray(partStart, partStart + 2).toString("latin1") === "--") break;
    const headerStart = partStart + 2; // skip CRLF
    const headerEnd = body.indexOf("\r\n\r\n", headerStart);
    if (headerEnd < 0) break;
    const headerText = body.subarray(headerStart, headerEnd).toString("utf8");
    const nextBoundary = body.indexOf(sep, headerEnd + 4);
    if (nextBoundary < 0) break;
    const partData = body.subarray(headerEnd + 4, Math.max(headerEnd + 4, nextBoundary - 2));
    const nameMatch = /name="([^"]+)"/i.exec(headerText);
    if (nameMatch?.[1] === "image") {
      const fileMatch = /filename="([^"]+)"/i.exec(headerText);
      const filename = fileMatch?.[1] || `upload_${Date.now()}.png`;
      return { filename, bytes: Buffer.from(partData) };
    }
    pos = nextBoundary;
  }
  return null;
}
