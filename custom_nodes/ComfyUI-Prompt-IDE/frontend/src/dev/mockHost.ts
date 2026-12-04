import v4 from "../../../fixtures/v4-workflow.json";
import promptDocFixture from "../../../fixtures/prompt-document.json";
import { freezeDocument, importRawPrompt } from "../document/compile";
import { effectiveContent, newId, pair, polarities } from "../document/model";
import { configureLibraryPersistence } from "../document/persistence";
import { applyPromptOrganization, preparePromptOrganization } from "../document/organize";
import { previewPartition } from "../document/raw";
import { configureEditorHost, openFrozenDocument } from "../document/registry";
import { validateDocument } from "../document/validate";
import type { DocumentStore, FrozenPromptDocument, PromptAsset, StoredAsset, StoredWork } from "../document/types";
import { configureAssetUrl, configureHttp } from "../http";
import { configureIntegrations } from "../integrations/useIntegrations";
import { libraryClient } from "../library/client";

export type FixtureKind = "portrait-9" | "asset-tokens" | "raw-v4" | "empty";

const BINDING = { workflowId: "e4f05503-254d-440f-af31-13e24da53edb", nodeLocatorId: "97" };
const NOW = "2026-11-29T12:00:00.000Z";

function v4Text(nodeId: number): string {
  const node = v4.nodes.find((item) => item.id === nodeId);
  return typeof node?.widgets_values?.[0] === "string" ? node.widgets_values[0] : "";
}

export async function createFixtureFreeze(kind: FixtureKind): Promise<FrozenPromptDocument> {
  if (kind === "asset-tokens") {
    const doc = validateDocument(promptDocFixture);
    return freezeDocument(doc, { freezeId: newId(), createdAt: NOW });
  }
  if (kind === "empty") {
    const doc = importRawPrompt(
      { positive: "", negative: "", origin: pair(() => ({ kind: "manual" as const })) },
      { documentId: newId(), title: "空白练习", newId },
    );
    return freezeDocument(doc, { freezeId: newId(), createdAt: NOW });
  }

  const positive = v4Text(29);
  const negative = v4Text(30);
  const doc = importRawPrompt(
    {
      positive,
      negative,
      origin: pair((field) => ({
        kind: "import" as const,
        source: "workflow",
        workflowId: BINDING.workflowId,
        nodeId: BINDING.nodeLocatorId,
        field,
      })),
    },
    { documentId: newId(), title: kind === "raw-v4" ? "原始人像未整理" : "人像生产 · 逆光练习", newId },
  );
  const freeze = freezeDocument(doc, { freezeId: newId(), createdAt: NOW });
  if (kind === "raw-v4") return freeze;

  const tempStore = openFrozenDocument(freeze, "workflow", { workflowId: `preview-${newId()}`, nodeLocatorId: "tmp" });
  const plan = await preparePromptOrganization(tempStore, "portrait");
  if (plan.ok) {
    applyPromptOrganization(tempStore, plan.plan);
    const current = tempStore.session.document;
    for (const block of current.blocks) {
      for (const group of effectiveContent(block).groups) {
        if (group.title !== "人物锚定" && group.title !== "光影设定" && group.title !== "画质与色调") continue;
        for (const side of polarities) {
          for (const run of group.lanes[side].runs) {
            if (run.kind !== "opaque") continue;
            const part = previewPartition(run.raw, { separators: [",", ";", "newline"] });
            if (part.kind === "partition") {
              tempStore.dispatch({
                type: "split-raw-run",
                target: { instanceId: block.id, groupId: group.id, polarity: side, runId: run.id },
                partition: part.partition,
              });
            }
          }
        }
      }
    }
    return tempStore.session.frozen;
  }
  return freeze;
}

function makeMockSvgDataUrl(label: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${accent}"/><stop offset="100%" stop-color="#1d1d24"/></linearGradient></defs>
    <rect width="320" height="320" fill="url(#g)" rx="24"/>
    <circle cx="160" cy="128" r="46" fill="rgba(255,255,255,0.16)"/>
    <text x="160" y="255" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif" font-size="18" font-weight="600">${label}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function installDevPreviewBackend(initialFreeze: FrozenPromptDocument): {
  hostValues: Map<string, string | number | boolean>;
  createStore: (freeze: FrozenPromptDocument) => DocumentStore;
} {
  const hostValues = new Map<string, string | number | boolean>([
    ["scene", "image.png"],
    ["pose", "pose_ref.png"],
    ["checkpoint", "waiIllustriousSDXL_v170.safetensors"],
    ["characterLora", "si_illustrious_v1.safetensors"],
    ["styleLora", "CunnystyleV9.2.safetensors"],
    ["characterStrength", 0.95],
    ["styleStrength", 0.8],
  ]);

  const hostInputs = {
    options: () => ["waiIllustriousSDXL_v170.safetensors", "si_illustrious_v1.safetensors", "CunnystyleV9.2.safetensors"],
    readHostInput: (target: { inputName: string }) => hostValues.get(target.inputName) ?? "",
    validateHostInput: () => {},
    applyHostInput: (target: { inputName: string }, value: string | number | boolean) => {
      hostValues.set(target.inputName, value);
    },
  };
  configureEditorHost(hostInputs);
  configureLibraryPersistence(libraryClient);

  configureIntegrations({
    hostInputs,
    targets: () => [
      { key: "scene", role: "reference", label: "场景图", target: { workflowId: BINDING.workflowId, nodeLocatorId: "8", expectedNodeType: "LoadImage", inputName: "scene" } },
      { key: "pose", role: "reference", label: "估姿源图", target: { workflowId: BINDING.workflowId, nodeLocatorId: "14", expectedNodeType: "LoadImage", inputName: "pose" } },
      { key: "checkpoint", role: "checkpoint", label: "基础模型", target: { workflowId: BINDING.workflowId, nodeLocatorId: "4", expectedNodeType: "CheckpointLoaderSimple", inputName: "checkpoint" } },
      { key: "characterLora", role: "lora", label: "角色 LoRA", weightTargetKeys: ["characterStrength"], target: { workflowId: BINDING.workflowId, nodeLocatorId: "20", expectedNodeType: "LoraLoader", inputName: "characterLora" } },
      { key: "styleLora", role: "lora", label: "风格 LoRA", weightTargetKeys: ["styleStrength"], target: { workflowId: BINDING.workflowId, nodeLocatorId: "21", expectedNodeType: "LoraLoader", inputName: "styleLora" } },
      { key: "characterStrength", role: "weight", label: "角色 LoRA 强度", target: { workflowId: BINDING.workflowId, nodeLocatorId: "31", expectedNodeType: "PrimitiveFloat", inputName: "characterStrength" } },
      { key: "styleStrength", role: "weight", label: "风格 LoRA 强度", target: { workflowId: BINDING.workflowId, nodeLocatorId: "32", expectedNodeType: "PrimitiveFloat", inputName: "styleStrength" } },
    ],
    async loadWorkflow() {},
    assetUrl: (path) => path,
  });

  const works = new Map<string, StoredWork>();
  const assets = new Map<string, StoredAsset>();
  const bindings = new Map<string, Record<string, unknown>>();

  const seedWork: StoredWork = { revision: newId(), updatedAt: NOW, freeze: initialFreeze };
  works.set(initialFreeze.document.id, seedWork);

  const sampleDoc = validateDocument(promptDocFixture);
  const sampleFreeze = freezeDocument(sampleDoc, { freezeId: newId(), createdAt: "2026-11-28T20:10:00.000Z" });
  works.set(sampleDoc.id, { revision: newId(), updatedAt: "2026-11-28T20:10:00.000Z", freeze: sampleFreeze });

  const presetAsset: PromptAsset = {
    kind: "prompt-ide.asset",
    id: newId(),
    title: "夕阳逆光氛围",
    description: "暖色逆光 + 柔焦发丝高光",
    tags: ["光影", "逆光"],
    content: {
      groupSeparator: pair(() => "\n"),
      groups: [{
        id: newId(),
        title: "光影预设",
        scope: { key: "lighting", label: "光影" },
        categories: [{ key: "lighting", label: "光影" }],
        enabled: true,
        locked: false,
        before: pair(() => null),
        lanes: {
          positive: { enabled: true, separator: ", ", runs: [{ id: newId(), kind: "opaque", enabled: true, locked: false, before: null, raw: "golden hour, rim light, volumetric lighting, (sunbeam:1.15)", origin: { kind: "manual" } }] },
          negative: { enabled: true, separator: ", ", runs: [{ id: newId(), kind: "opaque", enabled: true, locked: false, before: null, raw: "flat lighting, muddy shadows", origin: { kind: "manual" } }] },
        },
      }],
    },
    references: [],
  };
  assets.set(presetAsset.id, { revision: newId(), updatedAt: NOW, asset: presetAsset });

  const mockImgA = makeMockSvgDataUrl("Portrait_001.png", "#2e64b8");
  const mockImgB = makeMockSvgDataUrl("Sunset_002.png", "#b85c2e");

  const runs = [
    {
      submissionId: "run-001",
      createdAt: "2026-11-29T11:42:00.000Z",
      workflowId: BINDING.workflowId,
      state: "succeeded",
      promptId: "prompt-001",
      outputs: [{ nodeExecutionId: "75", filename: "portrait_00001_.png", subfolder: "", type: "output", url: mockImgA }],
      documents: [{ nodeExecutionId: "97", freeze: sampleFreeze }],
      submittedPrompt: { 97: { class_type: "PromptIDE", inputs: { positive: sampleFreeze.positive, negative: sampleFreeze.negative } } },
    },
    {
      submissionId: "run-002",
      createdAt: "2026-11-29T10:15:00.000Z",
      workflowId: BINDING.workflowId,
      state: "succeeded",
      promptId: "prompt-002",
      outputs: [{ nodeExecutionId: "75", filename: "sunset_00002_.png", subfolder: "", type: "output", url: mockImgB, cached: true }],
      documents: [{ nodeExecutionId: "97", freeze: initialFreeze }],
      submittedPrompt: { 97: { class_type: "PromptIDE", inputs: { positive: initialFreeze.positive, negative: initialFreeze.negative } } },
    },
  ];

  const llmConfig = {
    enabled: false,
    baseUrl: "",
    model: "",
    timeoutSeconds: 30,
    hasApiKey: false,
    apiKeyPreview: "",
  };

  configureHttp(async (path, init) => {
    const url = new URL(path, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.pathname === "/prompt-ide/bindings") {
      const workflowId = url.searchParams.get("workflowId") ?? "";
      const nodeLocatorId = url.searchParams.get("nodeLocatorId") ?? "";
      const key = `${workflowId}:${nodeLocatorId}`;
      if (method === "GET") {
        const record = bindings.get(key);
        return record
          ? Response.json({ ok: true, data: record })
          : Response.json({ ok: false, error: { code: "NOT_FOUND", message: "未找到绑定记录", retryable: false } }, { status: 404 });
      }
      if (method === "PUT") {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          workflowId: string; nodeLocatorId: string; freeze: FrozenPromptDocument;
          savedWorkId: string | null; savedRevision: string | null;
        };
        const bKey = `${payload.workflowId}:${payload.nodeLocatorId}`;
        const saved = { ...payload, revision: newId(), updatedAt: new Date().toISOString() };
        bindings.set(bKey, saved);
        return Response.json({ ok: true, data: saved });
      }
      if (method === "DELETE") {
        return Response.json({ ok: true, data: { deleted: bindings.delete(key) } });
      }
    }
    if (url.pathname === "/prompt-ide/works" && method === "GET") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const list = [...works.values()]
        .filter((item) => !q || item.freeze.document.title.toLowerCase().includes(q))
        .map((item) => ({ id: item.freeze.document.id, title: item.freeze.document.title, revision: item.revision, updatedAt: item.updatedAt }));
      return Response.json({ ok: true, data: { items: list, nextCursor: null } });
    }
    if (url.pathname.startsWith("/prompt-ide/works/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      if (method === "GET") {
        const record = works.get(id);
        return record
          ? Response.json({ ok: true, data: record })
          : Response.json({ ok: false, error: { code: "NOT_FOUND", message: "未找到作品", retryable: false } }, { status: 404 });
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { freeze: FrozenPromptDocument };
        const saved: StoredWork = { revision: newId(), updatedAt: new Date().toISOString(), freeze: body.freeze };
        works.set(id, saved);
        return Response.json({ ok: true, data: saved });
      }
    }
    if (url.pathname === "/prompt-ide/assets" && method === "GET") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const list = [...assets.values()]
        .filter((item) => !q || item.asset.title.toLowerCase().includes(q))
        .map((item) => ({
          id: item.asset.id, title: item.asset.title, description: item.asset.description,
          tags: item.asset.tags, revision: item.revision, updatedAt: item.updatedAt,
        }));
      return Response.json({ ok: true, data: { items: list, nextCursor: null } });
    }
    if (url.pathname.startsWith("/prompt-ide/assets/")) {
      const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      if (method === "GET") {
        const record = assets.get(id);
        return record ? Response.json({ ok: true, data: record }) : Response.json({ ok: false, error: { code: "NOT_FOUND", message: "未找到资产", retryable: false } }, { status: 404 });
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { asset: PromptAsset };
        const saved: StoredAsset = { revision: newId(), updatedAt: new Date().toISOString(), asset: body.asset };
        assets.set(id, saved);
        return Response.json({ ok: true, data: saved });
      }
    }
    if (url.pathname === "/prompt-ide/runs" && method === "GET") {
      return Response.json({
        ok: true,
        data: {
          items: runs.map((r) => ({
            submissionId: r.submissionId, createdAt: r.createdAt, workflowId: r.workflowId,
            state: r.state, promptId: r.promptId, outputs: r.outputs,
          })),
          nextCursor: null,
        },
      });
    }
    if (url.pathname.startsWith("/prompt-ide/runs/") && method === "GET") {
      const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      const run = runs.find((r) => r.submissionId === id);
      return run ? Response.json({ ok: true, data: run }) : Response.json({ ok: false, error: { code: "NOT_FOUND", message: "未找到运行记录", retryable: false } }, { status: 404 });
    }
    if (url.pathname === "/prompt-ide/runs/reconcile" && method === "POST") {
      return Response.json({ ok: true, data: [] });
    }
    if (url.pathname === "/prompt-ide/integrations/status") {
      return Response.json({
        ok: true,
        data: {
          providers: [
            { id: "keyword", state: "ready", capabilities: ["search"] },
            { id: "semantic", state: "idle", capabilities: ["search", "related"] },
          ],
        },
      });
    }
    if (url.pathname === "/prompt-ide/integrations/tags/custom") {
      return Response.json({
        ok: true,
        data: {
          directory: "ComfyUI/user/prompt-ide/tags",
          revision: "empty",
          files: [],
          entries: [],
        },
      });
    }
    if (url.pathname === "/prompt-ide/integrations/llm/settings") {
      if (method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          enabled?: boolean; baseUrl?: string; model?: string; apiKey?: string; clearApiKey?: boolean; timeoutSeconds?: number;
        };
        if (typeof body.enabled === "boolean") llmConfig.enabled = body.enabled;
        if (typeof body.baseUrl === "string") llmConfig.baseUrl = body.baseUrl.trim();
        if (typeof body.model === "string") llmConfig.model = body.model.trim();
        if (typeof body.timeoutSeconds === "number") llmConfig.timeoutSeconds = body.timeoutSeconds;
        if (body.clearApiKey) {
          llmConfig.hasApiKey = false;
          llmConfig.apiKeyPreview = "";
        } else if (body.apiKey?.trim()) {
          const trimmed = body.apiKey.trim();
          llmConfig.hasApiKey = true;
          llmConfig.apiKeyPreview = trimmed.length <= 8 ? "***" : `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
        }
      }
      return Response.json({ ok: true, data: { ...llmConfig } });
    }
    if (url.pathname === "/prompt-ide/integrations/llm/test" && method === "POST") {
      return Response.json({
        ok: true,
        data: { ok: true, latencyMs: 42, model: llmConfig.model || "mock-llm", message: "预览环境模拟连接成功。" },
      });
    }
    if (url.pathname === "/prompt-ide/integrations/scene-to-tags" && method === "POST") {
      return Response.json({
        ok: true,
        data: {
          engine: "offline",
          groups: [
            {
              groupKey: "subject",
              groupTitle: "触发词与主体",
              items: [{
                id: "scene-to-tags:1girl", canonical: "1girl", displayText: "1girl", translation: "一个女孩",
                category: "General", count: 8314081, score: 1.27, sourceQuery: "少女", matchKind: "alias", alternatives: [],
              }],
            },
            {
              groupKey: "wardrobe",
              groupTitle: "服装与配饰",
              items: [{
                id: "scene-to-tags:barefoot", canonical: "barefoot", displayText: "barefoot", translation: "赤足",
                category: "General", count: 497079, score: 1.22, sourceQuery: "没穿鞋", matchKind: "exact",
                alternatives: [{ canonical: "bare_legs", translation: "光腿", category: "General", count: 120000, score: 1.05 }],
              }],
            },
          ],
          negative: [{
            id: "scene-to-tags:blurry", canonical: "blurry", displayText: "blurry", translation: "模糊",
            category: "General", count: 308595, score: 1.21, sourceQuery: "模糊", matchKind: "alias", alternatives: [],
          }],
        },
      });
    }
    if (url.pathname === "/mjr/am/version") {
      return Response.json({ ok: true, data: { version: "1.2.0" } });
    }
    if (url.pathname === "/mjr/am/health" || url.pathname === "/mjr/am/roots" || url.pathname === "/mjr/am/custom-roots") {
      return Response.json({ ok: true, data: { status: "ready", roots: [{ id: "custom-1", label: "本地参考图库" }] } });
    }
    if (url.pathname === "/mjr/am/list") {
      return Response.json({
        ok: true,
        data: {
          assets: [
            { id: 1, filename: "portrait_00001_.png", subfolder: "", type: "output", width: 768, height: 1368, mtime: 1732874520, rating: 5, tags: ["1girl", "rim light"], has_workflow: true },
            { id: 2, filename: "sunset_00002_.png", subfolder: "", type: "output", width: 768, height: 1368, mtime: 1732870500, rating: 4, tags: ["golden hour"], has_workflow: true },
          ],
          offset: 0,
          limit: 60,
          total: 2,
          has_more: false,
        },
      });
    }
    if (url.pathname.startsWith("/mjr/am/asset/") || url.pathname === "/mjr/am/metadata") {
      return Response.json({
        ok: true,
        data: {
          geninfo: {
            positive: { value: "1girl, solo, light green hair, (long hair:1.2), rim light" },
            negative: { value: "lowres, worst quality, bad anatomy" },
            all_positive_prompts: ["1girl, solo, light green hair, (long hair:1.2), rim light"],
            all_negative_prompts: ["lowres, worst quality, bad anatomy"],
          },
        },
      });
    }
    if (url.pathname === "/api/lm/init-status") {
      return Response.json({ status: "complete" });
    }
    if (url.pathname === "/api/lm/loras/list") {
      return Response.json({
        items: [
          { file_name: "si_illustrious_v1", file_path: "C:/models/loras/si_illustrious_v1.safetensors", folder: "characters", base_model: "Illustrious", civitai: { trainedWords: ["si_endfield", "light green hair"] } },
          { file_name: "CunnystyleV9.2", file_path: "C:/models/loras/CunnystyleV9.2.safetensors", folder: "styles", base_model: "Illustrious", civitai: { trainedWords: ["cunnystyle"] } },
        ],
        page: 1,
        page_size: 40,
        total: 2,
        total_pages: 1,
      });
    }
    if (url.pathname === "/api/lm/checkpoints/list") {
      return Response.json({
        items: [
          { file_name: "waiNSFWIllustrious_v140", file_path: "C:/models/checkpoints/waiNSFWIllustrious_v140.safetensors", folder: "illustrious", base_model: "Illustrious", civitai: { trainedWords: [] } },
        ],
        page: 1,
        page_size: 40,
        total: 1,
        total_pages: 1,
      });
    }
    if (url.pathname === "/api/lm/loras/metadata" || url.pathname === "/api/lm/checkpoints/metadata") {
      return Response.json({
        success: true,
        metadata: {
          description: "Illustrious / SDXL 风格与人物微调模型，建议强度 0.7 - 0.9。",
          trainedWords: ["si_endfield", "light green hair", "cunnystyle"],
        },
        partial: false,
        offline: false,
      });
    }
    return Response.json({ ok: true, data: {} });
  });

  configureAssetUrl((path) => {
    if (path.includes("asset/1") || path.includes("portrait_00001_")) return mockImgA;
    if (path.includes("asset/2") || path.includes("sunset_00002_")) return mockImgB;
    return path;
  });

  return {
    hostValues,
    createStore(freeze: FrozenPromptDocument) {
      return openFrozenDocument(freeze, "workflow", BINDING);
    },
  };
}
