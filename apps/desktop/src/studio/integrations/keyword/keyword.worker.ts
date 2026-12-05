import { fetchStaticJson } from "@/api/http";
import dictionaryUrl from "./data/tags.json?url";
import {
  decodeTagDictionary,
  lookupAndCheckKeys,
  mergeCustomTagEntries,
  type PreparedLookup,
  prepareKeywordLookup,
} from "./keywordIndex";
import { createKeywordSearcher } from "./keywordSearch";
import type {
  CustomTagOverlay,
  KeywordRequest,
  SpellcheckHit,
  TagCandidate,
  TagDictionary,
} from "./keywordTypes";

export type KeywordCommand =
  | { kind: "search"; request: KeywordRequest }
  | { kind: "lookupMany"; keys: string[] }
  | { kind: "applyCustomTags"; overlay: CustomTagOverlay | null };

type KeywordMessage = KeywordCommand & { id: number };

export type KeywordReply =
  | { id: number; kind: "search"; candidates: TagCandidate[] }
  | { id: number; kind: "lookupMany"; hits: SpellcheckHit[] }
  | { id: number; kind: "applyCustomTags"; revision: string; count: number }
  | { id: number; error: string };

interface WorkerScope {
  addEventListener: (type: "message", listener: (event: MessageEvent<KeywordMessage>) => void) => void;
  postMessage: (message: KeywordReply) => void;
}

const workerScope = globalThis as unknown as WorkerScope;

async function loadBaseDictionary(): Promise<TagDictionary> {
  const raw = await fetchStaticJson<unknown>(dictionaryUrl);
  return decodeTagDictionary(raw);
}

let baseReady: Promise<TagDictionary> | undefined;
let activeOverlayRevision = "";
let activeDictionary: TagDictionary | undefined;
let activeLookup: PreparedLookup | undefined;
let activeSearcher: ((request: KeywordRequest) => TagCandidate[]) | undefined;

async function ensureBaseDictionary(): Promise<TagDictionary> {
  baseReady ??= loadBaseDictionary().catch((error: unknown) => {
    baseReady = undefined;
    throw error;
  });
  return baseReady;
}

function applyOverlay(
  base: TagDictionary,
  overlay: CustomTagOverlay | null,
): { dictionary: TagDictionary; lookup: PreparedLookup } {
  const nextRevision = overlay && overlay.entries.length > 0 ? overlay.revision : "";
  if (!activeDictionary || !activeLookup || nextRevision !== activeOverlayRevision) {
    activeOverlayRevision = nextRevision;
    activeDictionary = mergeCustomTagEntries(base, overlay);
    activeLookup = prepareKeywordLookup(activeDictionary);
    activeSearcher = undefined;
  }
  return { dictionary: activeDictionary, lookup: activeLookup };
}

workerScope.addEventListener("message", (event: MessageEvent<KeywordMessage>) => {
  void handleMessage(event.data);
});

async function handleMessage(message: KeywordMessage): Promise<void> {
  const { id } = message;
  let reply: KeywordReply;
  try {
    const base = await ensureBaseDictionary();
    if (message.kind === "applyCustomTags") {
      const { dictionary } = applyOverlay(base, message.overlay);
      reply = {
        id,
        kind: "applyCustomTags",
        revision: dictionary.revision,
        count: message.overlay?.entries.length ?? 0,
      };
    } else {
      const { dictionary, lookup } = activeDictionary && activeLookup
        ? { dictionary: activeDictionary, lookup: activeLookup }
        : applyOverlay(base, null);
      if (message.kind === "lookupMany") {
        reply = { id, kind: "lookupMany", hits: [...lookupAndCheckKeys(lookup, [...message.keys])] };
      } else {
        activeSearcher ??= createKeywordSearcher(dictionary.entries);
        reply = { id, kind: "search", candidates: [...activeSearcher(message.request)] };
      }
    }
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) };
  }
  workerScope.postMessage(reply);
}
