import { toCanonicalTagKey } from "@/lib/tagNormalize";
import { studioApi } from "@/studio/api";
import type { CustomTagsResponse } from "@/studio/contracts/intelligence";
import type { KeywordCommand, KeywordReply } from "./keyword.worker";
import type { CustomTagOverlay, KeywordRequest, SpellcheckHit, TagCandidate } from "./keywordTypes";

let worker: Worker | undefined;
let nextId = 0;
let customSyncedRevision: string | undefined;
let customSyncAttempted = false;
let customSyncPromise: Promise<void> | undefined;

const pending = new Map<number, (reply: KeywordReply) => void>();

function canUseWorker(): boolean {
  return typeof Worker !== "undefined";
}

function keywordWorker(): Worker {
  if (worker) {
    return worker;
  }
  const instance = new Worker(new URL("./keyword.worker.ts", import.meta.url), { type: "module" });
  instance.onmessage = ({ data }: MessageEvent<KeywordReply>) => {
    pending.get(data.id)?.(data);
  };
  instance.onerror = (event) => {
    if (worker !== instance) {
      return;
    }
    instance.terminate();
    worker = undefined;
    customSyncedRevision = undefined;
    for (const [id, resolver] of pending) {
      resolver({ id, error: event.message || "Keyword dictionary failed to load" });
    }
  };
  worker = instance;
  return worker;
}

async function requestKeywordWorker(
  command: KeywordCommand,
  signal?: AbortSignal,
): Promise<Exclude<KeywordReply, { error: string }>> {
  signal?.throwIfAborted();
  const instance = keywordWorker();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener("abort", abort);
      pending.delete(id);
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    pending.set(id, (reply) => {
      cleanup();
      if ("error" in reply) {
        reject(new Error(reply.error));
      } else {
        resolve(reply);
      }
    });
    try {
      instance.postMessage({ id, ...command });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function toPlainOverlay(data: CustomTagsResponse): CustomTagOverlay | null {
  if (data.entries.length === 0) {
    return null;
  }
  return {
    directory: data.directory,
    revision: data.revision,
    entries: data.entries.map((entry) => ({
      canonical: entry.canonical,
      ...(entry.translation ? { translation: entry.translation } : {}),
      ...(entry.category ? { category: entry.category } : {}),
      ...(entry.count !== undefined ? { count: entry.count } : {}),
      ...(entry.aliases ? { aliases: [...entry.aliases] } : {}),
      ...(entry.wiki ? { wiki: entry.wiki } : {}),
    })),
  };
}

async function ensureCustomOverlaySynced(signal?: AbortSignal): Promise<void> {
  if (!canUseWorker() || customSyncAttempted) {
    return;
  }
  customSyncPromise ??= (async () => {
    try {
      const data = await studioApi.getCustomTags();
      const overlay = toPlainOverlay(data);
      if (!overlay) {
        customSyncAttempted = true;
        return;
      }
      if (customSyncedRevision === overlay.revision) {
        customSyncAttempted = true;
        return;
      }
      await requestKeywordWorker({ kind: "applyCustomTags", overlay });
      customSyncedRevision = overlay.revision;
      customSyncAttempted = true;
    } catch {
      // Allow subsequent calls to retry sync.
    } finally {
      customSyncPromise = undefined;
    }
  })();
  await customSyncPromise;
  signal?.throwIfAborted();
}

export async function applyCustomTags(data: CustomTagsResponse | null): Promise<void> {
  if (!canUseWorker()) {
    return;
  }
  customSyncAttempted = true;
  const overlay = data ? toPlainOverlay(data) : null;
  await requestKeywordWorker({ kind: "applyCustomTags", overlay });
  customSyncedRevision = overlay?.revision;
}

export async function searchKeywords(request: KeywordRequest, signal?: AbortSignal): Promise<TagCandidate[]> {
  if (!canUseWorker()) {
    return [];
  }
  await ensureCustomOverlaySynced(signal);
  const reply = await requestKeywordWorker(
    {
      kind: "search",
      request: {
        query: request.query,
        limit: request.limit,
        categories: request.categories ? [...request.categories] : undefined,
      },
    },
    signal,
  );
  if (reply.kind !== "search") {
    throw new Error("Invalid keyword search response");
  }
  return reply.candidates;
}

export async function lookupAndCheckTags(tags: Iterable<string>): Promise<SpellcheckHit[]> {
  if (!canUseWorker()) {
    return [];
  }
  const keys = [...new Set([...tags].map((t) => toCanonicalTagKey(t)).filter(Boolean))];
  if (keys.length === 0) {
    return [];
  }
  await ensureCustomOverlaySynced();
  const reply = await requestKeywordWorker({ kind: "lookupMany", keys });
  if (reply.kind !== "lookupMany") {
    throw new Error("Invalid keyword spellcheck response");
  }
  return reply.hits;
}
