import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import {
  buildObjectInfoPayload,
  buildSystemStatsPayload,
  extractPromptExecutionMeta,
  isRecord,
  jsonResponse,
  mergeDeployedLorasFromSimState,
  parseMultipartImage,
  readBody,
  safeJsonParse,
  validatePromptGraph,
} from "./comfy_helpers.ts";
import { makeSyntheticPng } from "./png.ts";

export type MockComfyMode =
  | "normal"
  | "serverAssignedPromptId"
  | "slowCancellable"
  | "error"
  | "nodeErrors"
  | "dropWsMidRun";

export interface RecordedPromptSubmission {
  effectivePromptId: string;
  requestedPromptId: string | null;
  clientId: string | null;
  prompt: Record<string, unknown>;
}

interface ImageRef {
  filename: string;
  subfolder: string;
  type: "output" | "temp";
}

interface HistoryEntry {
  prompt: [number, string, Record<string, unknown>];
  outputs: Record<string, { images: ImageRef[] }>;
  status: { status_str: string; completed: boolean };
}

interface QueuedPrompt {
  number: number;
  promptId: string;
  clientId: string | null;
  prompt: Record<string, unknown>;
  mode: MockComfyMode;
}

export class MockComfyServer {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly socketClients = new Map<WebSocket, string | null>();
  private port = 0;
  private promptCounter = 0;
  private activeJob: QueuedPrompt | null = null;
  private readonly pendingQueue: QueuedPrompt[] = [];
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly interruptedPromptIds = new Set<string>();
  private readonly historyMap = new Map<string, HistoryEntry>();
  private readonly outputFiles = new Map<string, Buffer>();
  private readonly tempFiles = new Map<string, Buffer>();
  private readonly inputFiles = new Map<string, Buffer>();
  private simStateFile: string | null = null;

  public online = true;
  public mode: MockComfyMode = "normal";
  public slowDelayMs = 8_000;
  public validateModels = false;
  public validateInputFiles = false;
  public errorNodeId = "3";
  public errorMessage = "Simulated ComfyUI execution error";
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
    wss.on("connection", (ws, req) => {
      const reqUrl = new URL(req.url ?? "/", this.baseUrl);
      const clientId = reqUrl.searchParams.get("clientId");
      this.socketClients.set(ws, clientId);
      ws.on("close", () => this.socketClients.delete(ws));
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

  attachSimStateFile(filePath: string): void {
    this.simStateFile = filePath;
  }

  registerLora(name: string): void {
    if (name && !this.loras.includes(name)) {
      this.loras.push(name);
    }
  }

  registerCheckpoint(name: string): void {
    if (name && !this.checkpoints.includes(name)) {
      this.checkpoints.push(name);
    }
  }

  dropWebSockets(): void {
    for (const ws of [...this.socketClients.keys()]) {
      ws.terminate();
    }
    this.socketClients.clear();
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
    this.clearActiveTimers();
    this.pendingQueue.length = 0;
    this.activeJob = null;
    for (const ws of this.socketClients.keys()) {
      ws.close();
    }
    this.socketClients.clear();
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

  private getEffectiveLoras(): string[] {
    return mergeDeployedLorasFromSimState(this.loras, this.simStateFile);
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.online) {
      jsonResponse(res, 503, { error: "ComfyUI simulator offline" });
      return;
    }
    const url = new URL(req.url ?? "/", this.baseUrl);
    const pathname = url.pathname;

    if (pathname === "/system_stats" && req.method === "GET") {
      jsonResponse(res, 200, buildSystemStatsPayload());
      return;
    }

    if (pathname === "/object_info" && req.method === "GET") {
      jsonResponse(res, 200, buildObjectInfoPayload(this.checkpoints, this.getEffectiveLoras()));
      return;
    }

    if (pathname === "/queue" && req.method === "GET") {
      jsonResponse(res, 200, {
        queue_running: this.activeJob ? [[this.activeJob.number, this.activeJob.promptId, {}]] : [],
        queue_pending: this.pendingQueue.map((j) => [j.number, j.promptId, {}]),
      });
      return;
    }

    if (pathname === "/queue" && req.method === "POST") {
      const raw = await readBody(req);
      const parsed = safeJsonParse(raw);
      if (isRecord(parsed)) {
        if (parsed.clear === true) {
          this.pendingQueue.length = 0;
        }
        const delIds = Array.isArray(parsed.delete) ? parsed.delete : [];
        for (const item of delIds) {
          if (typeof item !== "string") continue;
          const idx = this.pendingQueue.findIndex((j) => j.promptId === item);
          if (idx >= 0) {
            this.pendingQueue.splice(idx, 1);
          }
          if (this.activeJob?.promptId === item) {
            this.interruptActiveJob();
          }
        }
      }
      jsonResponse(res, 200, { ok: true });
      return;
    }

    if (pathname === "/interrupt" && req.method === "POST") {
      this.interruptActiveJob();
      jsonResponse(res, 200, { ok: true });
      return;
    }

    if (pathname === "/prompt" && req.method === "POST") {
      const raw = await readBody(req);
      const parsed = safeJsonParse(raw);
      if (!isRecord(parsed) || !isRecord(parsed.prompt)) {
        jsonResponse(res, 400, {
          error: { type: "invalid_prompt", message: "Missing or non-object 'prompt' field" },
          node_errors: {},
        });
        return;
      }

      const prompt = parsed.prompt;
      if (this.mode === "nodeErrors") {
        jsonResponse(res, 400, {
          error: {
            type: "prompt_outputs_failed_validation",
            message: "Prompt outputs failed validation",
          },
          node_errors: {
            [this.errorNodeId]: {
              errors: [
                {
                  type: "value_not_in_list",
                  message: "Simulated node validation error",
                  details: "ckpt_name",
                },
              ],
            },
          },
        });
        return;
      }

      if (this.validateModels || this.validateInputFiles) {
        const validationErr = validatePromptGraph(prompt, {
          checkpoints: new Set(this.checkpoints),
          loras: new Set(this.getEffectiveLoras()),
          inputFiles: new Set(this.inputFiles.keys()),
          validateModels: this.validateModels,
          validateInputFiles: this.validateInputFiles,
        });
        if (validationErr) {
          jsonResponse(res, 400, validationErr);
          return;
        }
      }

      const requestedId =
        typeof parsed.prompt_id === "string" && parsed.prompt_id ? parsed.prompt_id : null;
      const clientId = typeof parsed.client_id === "string" ? parsed.client_id : null;
      this.promptCounter += 1;
      const effectivePromptId =
        this.mode === "serverAssignedPromptId"
          ? `srv-${crypto.randomUUID().slice(0, 8)}`
          : (requestedId ?? crypto.randomUUID());

      this.submissions.push({
        effectivePromptId,
        requestedPromptId: requestedId,
        clientId,
        prompt,
      });

      const job: QueuedPrompt = {
        number: this.promptCounter,
        promptId: effectivePromptId,
        clientId,
        prompt,
        mode: this.mode,
      };
      this.pendingQueue.push(job);
      jsonResponse(res, 200, {
        prompt_id: effectivePromptId,
        number: job.number,
        node_errors: {},
      });
      this.pumpQueue();
      return;
    }

    if (pathname === "/history" && req.method === "GET") {
      const obj: Record<string, HistoryEntry> = {};
      for (const [k, v] of this.historyMap.entries()) {
        obj[k] = v;
      }
      jsonResponse(res, 200, obj);
      return;
    }

    if (pathname.startsWith("/history/") && req.method === "GET") {
      const id = decodeURIComponent(pathname.slice("/history/".length));
      const entry = this.historyMap.get(id);
      jsonResponse(res, 200, entry ? { [id]: entry } : {});
      return;
    }

    if (pathname === "/upload/image" && req.method === "POST") {
      const contentType = req.headers["content-type"] ?? "";
      const body = await readBody(req);
      const uploaded = parseMultipartImage(contentType, body);
      if (!uploaded) {
        jsonResponse(res, 400, { error: "Missing multipart image part" });
        return;
      }
      this.inputFiles.set(uploaded.filename, uploaded.bytes);
      jsonResponse(res, 200, { name: uploaded.filename, subfolder: "", type: "input" });
      return;
    }

    if (pathname === "/view" && req.method === "GET") {
      const filename = url.searchParams.get("filename") ?? "";
      const type = url.searchParams.get("type") ?? "output";
      const store =
        type === "input" ? this.inputFiles : type === "temp" ? this.tempFiles : this.outputFiles;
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

    jsonResponse(res, 404, { error: `Unknown ComfyUI route: ${pathname}` });
  }

  private scheduleTimer(fn: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      fn();
    }, delayMs);
    this.activeTimers.add(timer);
  }

  private clearActiveTimers(): void {
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
  }

  private interruptActiveJob(): void {
    const job = this.activeJob;
    if (!job) return;
    this.interruptedPromptIds.add(job.promptId);
    this.clearActiveTimers();
    this.historyMap.set(job.promptId, {
      prompt: [job.number, job.promptId, job.prompt],
      outputs: {},
      status: { status_str: "error", completed: false },
    });
    this.activeJob = null;
    this.sendJson({ type: "execution_interrupted", data: { prompt_id: job.promptId } }, job.clientId);
    this.pumpQueue();
  }

  private pumpQueue(): void {
    if (this.activeJob || this.pendingQueue.length === 0) return;
    const next = this.pendingQueue.shift();
    if (!next) return;
    this.activeJob = next;
    this.driveExecution(next);
  }

  private driveExecution(job: QueuedPrompt): void {
    const { promptId, prompt, mode, clientId, number: num } = job;
    const isCancelled = (): boolean =>
      this.interruptedPromptIds.has(promptId) || !this.online || this.activeJob?.promptId !== promptId;

    this.scheduleTimer(() => {
      if (isCancelled()) return;
      if (mode === "error") {
        this.historyMap.set(promptId, {
          prompt: [num, promptId, prompt],
          outputs: {},
          status: { status_str: "error", completed: false },
        });
        this.activeJob = null;
        this.sendJson(
          {
            type: "execution_error",
            data: {
              prompt_id: promptId,
              node_id: this.errorNodeId,
              exception_message: this.errorMessage,
            },
          },
          clientId,
        );
        this.pumpQueue();
        return;
      }

      this.sendJson({ type: "progress", data: { prompt_id: promptId, node: "3", value: 1, max: 4 } }, clientId);
      this.sendBinaryPreview(
        promptId,
        "3",
        makeSyntheticPng({ width: 48, height: 48, rgba: [110, 175, 240, 255] }),
        clientId,
      );

      if (mode === "dropWsMidRun") {
        this.dropWebSockets();
      }

      this.scheduleTimer(() => {
        if (isCancelled()) return;
        this.sendJson({ type: "progress", data: { prompt_id: promptId, node: "3", value: 2, max: 4 } }, clientId);

        const finishDelayMs = mode === "slowCancellable" ? this.slowDelayMs : 45;
        this.scheduleTimer(() => {
          if (isCancelled()) return;
          this.sendJson({ type: "progress", data: { prompt_id: promptId, node: "3", value: 4, max: 4 } }, clientId);

          const meta = extractPromptExecutionMeta(prompt);
          const tag = promptId.slice(0, 8);
          const promptChunk = JSON.stringify(prompt);
          const outputs: Record<string, { images: ImageRef[] }> = {};

          for (const [nodeIdx, spec] of meta.outputNodes.entries()) {
            const refs: ImageRef[] = [];
            for (let idx = 0; idx < meta.batchSize; idx += 1) {
              const name =
                meta.batchSize === 1
                  ? `${spec.prefix}_${num}_${tag}.png`
                  : `${spec.prefix}_${num}_${idx + 1}_${tag}.png`;
              const png = makeSyntheticPng({
                width: meta.width,
                height: meta.height,
                rgba: [(90 + idx * 35 + nodeIdx * 40) % 250, (130 + nodeIdx * 25) % 250, 215, 255],
                textChunks: { prompt: promptChunk },
              });
              if (spec.type === "temp") {
                this.tempFiles.set(name, png);
              } else {
                this.outputFiles.set(name, png);
              }
              refs.push({ filename: name, subfolder: "", type: spec.type });
            }
            outputs[spec.nodeId] = { images: refs };
          }

          const entry: HistoryEntry = {
            prompt: [num, promptId, prompt],
            outputs,
            status: { status_str: "success", completed: true },
          };
          this.historyMap.set(promptId, entry);
          this.activeJob = null;

          for (const [nodeId, out] of Object.entries(outputs)) {
            this.sendJson(
              { type: "executed", data: { prompt_id: promptId, node: nodeId, output: out } },
              clientId,
            );
          }
          this.sendJson({ type: "execution_success", data: { prompt_id: promptId } }, clientId);
          this.pumpQueue();
        }, finishDelayMs);
      }, 25);
    }, 25);
  }

  private targetSockets(clientId: string | null): WebSocket[] {
    const openAll: WebSocket[] = [];
    const matched: WebSocket[] = [];
    for (const [ws, cid] of this.socketClients.entries()) {
      if (ws.readyState !== ws.OPEN) continue;
      openAll.push(ws);
      if (clientId && cid === clientId) {
        matched.push(ws);
      }
    }
    return matched.length > 0 ? matched : openAll;
  }

  private sendJson(payload: unknown, clientId: string | null): void {
    const encoded = JSON.stringify(payload);
    for (const ws of this.targetSockets(clientId)) {
      ws.send(encoded);
    }
  }

  private sendBinaryPreview(
    promptId: string,
    nodeId: string,
    pngBytes: Buffer,
    clientId: string | null,
  ): void {
    const meta = Buffer.from(
      JSON.stringify({ prompt_id: promptId, node_id: nodeId, image_type: "image/png" }),
      "utf8",
    );
    const header = Buffer.alloc(8);
    header.writeUInt32BE(4, 0);
    header.writeUInt32BE(meta.length, 4);
    const frame = Buffer.concat([header, meta, pngBytes]);
    for (const ws of this.targetSockets(clientId)) {
      ws.send(frame, { binary: true });
    }
  }
}
