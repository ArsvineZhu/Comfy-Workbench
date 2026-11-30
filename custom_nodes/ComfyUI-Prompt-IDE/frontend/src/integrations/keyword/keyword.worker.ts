import dictionaryUrl from './data/tags.json?url'
import type { KeywordRequest, TagCandidate } from '../../../../contracts/integrations'
import {
  buildKeywordIndex,
  decodeTagDictionary,
  exactKeywordTranslations,
  mergeCustomTagEntries,
  prepareKeywordLookup,
  type CustomTagOverlay,
  type TagDictionary,
} from './keywordIndex'

export type KeywordCommand =
  | { kind: 'search'; request: KeywordRequest }
  | { kind: 'translations'; keys: string[] }
  | { kind: 'set-custom'; overlay: CustomTagOverlay | null }
export type KeywordMessage = KeywordCommand & { id: number }
export type KeywordReply =
  | { id: number; kind: 'search'; candidates: TagCandidate[] }
  | { id: number; kind: 'translations'; values: Array<string | null> }
  | { id: number; kind: 'set-custom'; revision: string; count: number }
  | { id: number; error: string }

async function loadBaseDictionary(): Promise<TagDictionary> {
  const response = await fetch(dictionaryUrl)
  if (!response.ok) throw new Error(`关键词词典加载失败（${response.status}）`)
  return decodeTagDictionary(await response.json())
}

let baseReady: Promise<TagDictionary> | undefined
let activeOverlayRevision = ''
let activeDictionary: TagDictionary | undefined
let activeLookup: ReturnType<typeof prepareKeywordLookup> | undefined
let searchReady: ReturnType<typeof buildKeywordIndex> | undefined

async function ensureBaseDictionary(): Promise<TagDictionary> {
  baseReady ??= loadBaseDictionary().catch((error: unknown) => {
    baseReady = undefined
    throw error
  })
  return baseReady
}

function applyOverlay(base: TagDictionary, overlay: CustomTagOverlay | null): { dictionary: TagDictionary; lookup: ReturnType<typeof prepareKeywordLookup> } {
  const nextRevision = overlay && overlay.entries.length ? overlay.revision : ''
  if (!activeDictionary || !activeLookup || nextRevision !== activeOverlayRevision) {
    activeOverlayRevision = nextRevision
    activeDictionary = mergeCustomTagEntries(base, overlay)
    activeLookup = prepareKeywordLookup(activeDictionary)
    searchReady = undefined
  }
  return { dictionary: activeDictionary, lookup: activeLookup }
}

globalThis.addEventListener('message', async (event: MessageEvent<KeywordMessage>) => {
  const message = event.data
  const { id } = message
  let reply: KeywordReply
  try {
    const base = await ensureBaseDictionary()
    if (message.kind === 'set-custom') {
      const { dictionary } = applyOverlay(base, message.overlay)
      reply = { id, kind: 'set-custom', revision: dictionary.revision, count: message.overlay?.entries.length ?? 0 }
    } else {
      const { dictionary, lookup } = activeDictionary && activeLookup
        ? { dictionary: activeDictionary, lookup: activeLookup }
        : applyOverlay(base, null)
      if (message.kind === 'translations') {
        reply = { id, kind: 'translations', values: exactKeywordTranslations(lookup, message.keys) }
      } else {
        searchReady ??= buildKeywordIndex(dictionary, lookup).catch((error: unknown) => {
          searchReady = undefined
          throw error
        })
        reply = { id, kind: 'search', candidates: (await searchReady)(message.request) }
      }
    }
  } catch (error) {
    reply = { id, error: error instanceof Error ? error.message : String(error) }
  }
  globalThis.postMessage(reply)
})
