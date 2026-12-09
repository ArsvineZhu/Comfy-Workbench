import fs from "node:fs";
import type http from "node:http";

export function buildSystemStatsPayload(): Record<string, unknown> {
  return {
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
  };
}

export function buildObjectInfoPayload(
  checkpoints: readonly string[],
  loras: readonly string[],
): Record<string, unknown> {
  return {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [checkpoints] } } },
    LoraLoader: { input: { required: { lora_name: [loras] } } },
    LoraLoaderModelOnly: { input: { required: { lora_name: [loras] } } },
    KSampler: {
      input: {
        required: {
          sampler_name: [["euler", "euler_ancestral", "dpmpp_2m"]],
          scheduler: [["normal", "karras", "sgm_uniform"]],
        },
      },
    },
  };
}

export function mergeDeployedLorasFromSimState(
  baseLoras: readonly string[],
  simStateFile: string | null,
): string[] {
  const merged = [...baseLoras];
  if (!simStateFile) return merged;
  try {
    const raw = fs.readFileSync(simStateFile, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && Array.isArray(parsed.deployedLoras)) {
      for (const item of parsed.deployedLoras) {
        if (typeof item === "string" && item.trim() && !merged.includes(item)) {
          merged.push(item);
        }
      }
    }
  } catch {
    // Sim state file may not exist yet or be mid-write.
  }
  return merged;
}

export interface PromptValidationError {
  error: { type: string; message: string };
  node_errors: Record<
    string,
    { errors: Array<{ type: string; message: string; details: string }> }
  >;
}

export interface OutputNodeSpec {
  nodeId: string;
  type: "output" | "temp";
  prefix: string;
}

export interface PromptExecutionMeta {
  batchSize: number;
  width: number;
  height: number;
  outputNodes: OutputNodeSpec[];
}

export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function jsonResponse(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

export async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  }
  return Buffer.concat(chunks);
}

export function safeJsonParse(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

export function validatePromptGraph(
  prompt: Record<string, unknown>,
  opts: {
    checkpoints: ReadonlySet<string>;
    loras: ReadonlySet<string>;
    inputFiles: ReadonlySet<string>;
    validateModels: boolean;
    validateInputFiles: boolean;
  },
): PromptValidationError | null {
  const nodeErrors: PromptValidationError["node_errors"] = {};

  const addError = (nodeId: string, type: string, message: string, details: string): void => {
    const existing = nodeErrors[nodeId] ?? { errors: [] };
    existing.errors.push({ type, message, details });
    nodeErrors[nodeId] = existing;
  };

  for (const [nodeId, rawNode] of Object.entries(prompt)) {
    if (!isRecord(rawNode)) continue;
    const classType = typeof rawNode.class_type === "string" ? rawNode.class_type : "";
    const inputs = isRecord(rawNode.inputs) ? rawNode.inputs : null;
    if (!inputs) continue;

    if (opts.validateModels && classType === "CheckpointLoaderSimple") {
      const ckpt = inputs.ckpt_name;
      if (typeof ckpt === "string" && ckpt.trim() && !opts.checkpoints.has(ckpt)) {
        addError(
          nodeId,
          "value_not_in_list",
          `Checkpoint not found: '${ckpt}'`,
          `ckpt_name: '${ckpt}' not in available checkpoints`,
        );
      }
    }

    if (
      opts.validateModels &&
      (classType === "LoraLoader" || classType === "LoraLoaderModelOnly")
    ) {
      const lora = inputs.lora_name;
      if (typeof lora === "string" && lora.trim() && !opts.loras.has(lora)) {
        addError(
          nodeId,
          "value_not_in_list",
          `LoRA not found: '${lora}'`,
          `lora_name: '${lora}' not in available loras`,
        );
      }
    }

    if (opts.validateInputFiles && classType === "LoadImage") {
      const image = inputs.image;
      if (typeof image === "string" && image.trim() && !opts.inputFiles.has(image)) {
        addError(
          nodeId,
          "value_not_in_list",
          `Invalid image file: '${image}'`,
          `image: '${image}' does not exist in ComfyUI input directory`,
        );
      }
    }
  }

  if (Object.keys(nodeErrors).length === 0) return null;
  return {
    error: {
      type: "prompt_outputs_failed_validation",
      message: "Prompt outputs failed validation",
    },
    node_errors: nodeErrors,
  };
}

const PRIMARY_LATENT_CLASS_TYPES = new Set([
  "EmptyLatentImage",
  "EmptySD3LatentImage",
  "EmptyFlux2LatentImage",
]);

export function extractPromptExecutionMeta(prompt: Record<string, unknown>): PromptExecutionMeta {
  let primaryBatchSize: number | null = null;
  let fallbackBatchSize: number | null = null;
  let primaryWidth: number | null = null;
  let fallbackWidth: number | null = null;
  let primaryHeight: number | null = null;
  let fallbackHeight: number | null = null;
  const outputNodes: OutputNodeSpec[] = [];

  for (const [nodeId, rawNode] of Object.entries(prompt)) {
    if (!isRecord(rawNode)) continue;
    const classType = typeof rawNode.class_type === "string" ? rawNode.class_type : "";
    const isPrimaryLatent = PRIMARY_LATENT_CLASS_TYPES.has(classType);
    const inputs = isRecord(rawNode.inputs) ? rawNode.inputs : null;

    if (inputs) {
      const rawBatch = inputs.batch_size;
      if (typeof rawBatch === "number" && Number.isFinite(rawBatch) && rawBatch >= 1) {
        const clamped = Math.min(16, Math.floor(rawBatch));
        if (isPrimaryLatent) {
          primaryBatchSize = clamped;
        } else if (fallbackBatchSize === null) {
          fallbackBatchSize = clamped;
        }
      }
      const rawWidth = inputs.width;
      if (typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth >= 16) {
        const clamped = Math.max(32, Math.min(256, Math.floor(rawWidth)));
        if (isPrimaryLatent) {
          primaryWidth = clamped;
        } else if (fallbackWidth === null) {
          fallbackWidth = clamped;
        }
      }
      const rawHeight = inputs.height;
      if (typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight >= 16) {
        const clamped = Math.max(32, Math.min(256, Math.floor(rawHeight)));
        if (isPrimaryLatent) {
          primaryHeight = clamped;
        } else if (fallbackHeight === null) {
          fallbackHeight = clamped;
        }
      }
    }

    if (classType === "SaveImage") {
      const rawPrefix =
        inputs && typeof inputs.filename_prefix === "string" && inputs.filename_prefix.trim()
          ? inputs.filename_prefix.trim().replace(/[^a-zA-Z0-9._-]/g, "_")
          : `sim_out_${nodeId}`;
      outputNodes.push({ nodeId, type: "output", prefix: rawPrefix });
    } else if (classType === "PreviewImage") {
      outputNodes.push({ nodeId, type: "temp", prefix: `sim_preview_${nodeId}` });
    }
  }

  if (outputNodes.length === 0) {
    outputNodes.push(
      { nodeId: "75", type: "output", prefix: "sim_base" },
      { nodeId: "77", type: "output", prefix: "sim_final" },
    );
  }

  return {
    batchSize: primaryBatchSize ?? fallbackBatchSize ?? 1,
    width: primaryWidth ?? fallbackWidth ?? 64,
    height: primaryHeight ?? fallbackHeight ?? 64,
    outputNodes,
  };
}

export function parseMultipartImage(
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
