import type { JsonValue } from "@comfy-workbench/protocol";
import type {
  GalleryItem,
  GalleryListResponse,
  ImageMetadataResponse,
  ModelCatalogResponse,
  StagedInputResponse,
  SyncGalleryOutputsResponse,
} from "./contracts/media";

type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RawRecord)
    : null;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function adaptGalleryItem(raw: RawRecord, defaultScope: "output" | "input"): GalleryItem {
  // Already-adapted shape (e.g. unit-test fixtures)
  if (typeof raw.relativePath === "string" && typeof raw.filename === "string" && typeof raw.id === "string") {
    return raw as unknown as GalleryItem;
  }

  const sha256 = typeof raw.sha256 === "string" && raw.sha256 ? raw.sha256 : undefined;
  const path = typeof raw.path === "string" && raw.path ? raw.path : undefined;
  const name = asString(raw.name, path ?? (sha256 ? `${sha256.slice(0, 12)}.png` : "image.png"));
  const mediaUrl = asString(raw.mediaUrl);
  const thumbUrl = asString(raw.thumbUrl);
  const updatedAt = asString(raw.updatedAt);
  const isNsfw = asBool(raw.isNsfw);
  const redacted = asBool(raw.redacted);
  const scopeRaw = asString(raw.scope, defaultScope);
  const scope: "output" | "input" = scopeRaw === "input" ? "input" : "output";
  const sourceRaw = asString(raw.source);

  return {
    id: sha256 ?? path ?? name,
    scope,
    filename: name,
    subfolder: "",
    relativePath: path ?? name,
    sizeBytes: asNumber(raw.sizeBytes, 0),
    modifiedAt: updatedAt ? Date.parse(updatedAt) || 0 : asNumber(raw.modifiedAt, 0),
    thumbUrl: thumbUrl || mediaUrl,
    imageUrl: mediaUrl || thumbUrl,
    hasMetadata: !redacted,
    width: typeof raw.width === "number" ? raw.width : undefined,
    height: typeof raw.height === "number" ? raw.height : undefined,
    source: sourceRaw === "remote" ? "remote" : sourceRaw === "local" ? "local" : "archived",
    localSha256: sha256,
    nsfw: isNsfw
      ? { isNsfw: true, level: "explicit", score: 1, source: "server" }
      : null,
  };
}

export function adaptGalleryListResponse(
  raw: JsonValue,
  defaultScope: "output" | "input",
): GalleryListResponse {
  const rec = asRecord(raw);
  if (!rec) {
    return { items: [], total: 0, offset: 0, limit: 60, nextOffset: null };
  }
  const rawItems = Array.isArray(rec.items) ? rec.items : [];
  const items = rawItems
    .map((entry) => asRecord(entry))
    .filter((entry): entry is RawRecord => entry !== null)
    .map((entry) => adaptGalleryItem(entry, defaultScope));
  const total = asNumber(rec.total, items.length);
  const offset = asNumber(rec.offset, 0);
  const limit = asNumber(rec.limit, items.length || 60);
  const hasMore =
    typeof rec.hasMore === "boolean"
      ? rec.hasMore
      : typeof rec.nextOffset === "number";
  const nextOffset =
    typeof rec.nextOffset === "number"
      ? rec.nextOffset
      : hasMore
        ? offset + items.length
        : null;

  return {
    items,
    total,
    offset,
    limit,
    nextOffset,
  };
}

export function adaptModelCatalogResponse(
  raw: JsonValue,
  fallbackKind: "lora" | "checkpoint",
): ModelCatalogResponse {
  const rec = asRecord(raw);
  if (!rec) {
    return { items: [], total: 0 };
  }
  const online = asBool(rec.online, false);
  const rawItems = Array.isArray(rec.items) ? rec.items : [];
  const items = rawItems
    .map((entry) => asRecord(entry))
    .filter((entry): entry is RawRecord => entry !== null)
    .map((entry) => {
      if (typeof entry.id === "string" && typeof entry.relativePath === "string") {
        return entry as unknown as ModelCatalogResponse["items"][number];
      }
      const name = asString(entry.name);
      const kind: "lora" | "checkpoint" =
        entry.kind === "checkpoint" || entry.kind === "lora" ? entry.kind : fallbackKind;
      const source = asString(entry.source);
      return {
        id: name,
        kind,
        name,
        relativePath: name,
        triggerWords: Array.isArray(entry.triggerWords)
          ? entry.triggerWords.map(String)
          : [],
        topTags: [],
        sizeBytes: asNumber(entry.sizeBytes, 0),
        modifiedAt: asNumber(entry.modifiedAt, 0),
        sources: [source === "comfy" ? ("remote" as const) : ("local" as const)],
        availableOnActive: online,
      };
    });
  return {
    items,
    total: asNumber(rec.total, items.length),
  };
}

export function adaptStagedInputResponse(raw: JsonValue): StagedInputResponse {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      filename: "",
      subfolder: "",
      relativePath: "",
      widgetValue: "",
      imageUrl: "",
      thumbUrl: "",
    };
  }
  const sha256 = typeof rec.sha256 === "string" && rec.sha256 ? rec.sha256 : undefined;
  const filename = asString(rec.name, asString(rec.filename, sha256 ? `wb_${sha256.slice(0, 16)}.png` : ""));
  const subfolder = asString(rec.subfolder, "");
  const widgetValue = asString(rec.widgetValue, subfolder ? `${subfolder}/${filename}` : filename);
  const mediaUrl = asString(rec.mediaUrl, asString(rec.imageUrl));
  const thumbUrl = asString(rec.thumbUrl, mediaUrl);

  return {
    filename,
    subfolder,
    relativePath: asString(rec.relativePath, widgetValue),
    widgetValue,
    imageUrl: mediaUrl,
    thumbUrl: thumbUrl || mediaUrl,
    sha256,
    assetThumbUrl: thumbUrl || undefined,
    assetImageUrl: mediaUrl || undefined,
  };
}

export function adaptSyncGalleryResponse(raw: JsonValue): SyncGalleryOutputsResponse {
  const rec = asRecord(raw);
  if (!rec) {
    return { syncedCount: 0, skippedCount: 0, totalRemote: 0 };
  }
  const synced = asNumber(rec.synced, asNumber(rec.syncedCount, 0));
  const total = asNumber(rec.total, asNumber(rec.totalRemote, synced));
  const skipped = asNumber(rec.skippedCount, Math.max(0, total - synced));
  return {
    syncedCount: synced,
    skippedCount: skipped,
    totalRemote: total,
  };
}

function parseA1111Parameters(raw: string): {
  positive: string;
  negative: string;
  parameters: Record<string, string | number | boolean>;
} {
  const negIdx = raw.indexOf("Negative prompt:");
  const positive = (negIdx >= 0 ? raw.slice(0, negIdx) : raw).trim();
  let negative = "";
  const parameters: Record<string, string | number | boolean> = {};
  if (negIdx >= 0) {
    const afterNeg = raw.slice(negIdx + "Negative prompt:".length);
    const lines = afterNeg.split(/\r?\n/);
    const lastLine = lines.at(-1) ?? "";
    if (lastLine.includes("Steps:")) {
      negative = lines.slice(0, -1).join("\n").trim();
      for (const part of lastLine.split(",")) {
        const sep = part.indexOf(":");
        if (sep <= 0) continue;
        const k = part.slice(0, sep).trim();
        const v = part.slice(sep + 1).trim();
        const num = Number(v);
        parameters[k] = v !== "" && Number.isFinite(num) ? num : v;
      }
    } else {
      negative = afterNeg.trim();
    }
  }
  return { positive, negative, parameters };
}

export function adaptImageMetadataResponse(
  raw: JsonValue,
  scope: "output" | "input",
  path: string,
  sha256?: string | null,
): ImageMetadataResponse {
  const rec = asRecord(raw);
  if (rec && asRecord(rec.item) && typeof rec.positive === "string") {
    return rec as unknown as ImageMetadataResponse;
  }
  const rawParamsStr = rec && typeof rec.parameters === "string" ? rec.parameters : "";
  const rawText = rec ? asRecord(rec.rawText) : null;
  const parsed = parseA1111Parameters(rawParamsStr || asString(rawText?.parameters));
  const cleanSha = (rec && typeof rec.sha256 === "string" ? rec.sha256 : sha256) ?? undefined;
  const filename = path.split("/").pop() || (cleanSha ? `${cleanSha.slice(0, 12)}.png` : "image.png");
  const item: GalleryItem = {
    id: cleanSha ?? (path || filename),
    scope,
    filename,
    subfolder: "",
    relativePath: path || filename,
    sizeBytes: 0,
    modifiedAt: 0,
    thumbUrl: "",
    imageUrl: "",
    hasMetadata: Boolean(rawParamsStr || rawText || rec?.prompt || rec?.workflow),
    localSha256: cleanSha,
  };
  return {
    item,
    positive: parsed.positive,
    negative: parsed.negative,
    parameters: parsed.parameters,
  };
}
