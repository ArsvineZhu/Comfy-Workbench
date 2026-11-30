import { afterEach, expect, test, vi } from 'vitest'
import type { KeywordMessage, KeywordReply } from './keyword.worker'
import type { TagDictionary } from './keywordIndex'

const dictionary: TagDictionary = {
  revision: 'fixture',
  entries: [
    { canonical: 'long_hair', aliases: ['longhair', 'named'], translation: '长发', category: 'General', count: 10 },
    { canonical: 'named', aliases: [], translation: '原名', category: 'General', count: 5 },
    { canonical: 'character_(series)', aliases: [], translation: '角色', category: 'Character', count: 2 },
    { canonical: 'untranslated', aliases: [], category: 'General', count: 1 },
  ],
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
})

test('loads one keyword dictionary and serves translations before building the search index', async () => {
  const fetchDictionary = vi.fn(async () => Response.json(dictionary))
  const listen = vi.fn<(type: string, receive: (message: MessageEvent<KeywordMessage>) => Promise<void>) => void>()
  const post = vi.fn<(reply: KeywordReply) => void>()
  vi.stubGlobal('fetch', fetchDictionary)
  vi.stubGlobal('addEventListener', listen)
  vi.stubGlobal('postMessage', post)
  const build = vi.spyOn(await import('./keywordIndex'), 'buildKeywordIndex')
  await import('./keyword.worker')
  const receive = listen.mock.calls.find(([type]) => type === 'message')?.[1]
  if (!receive) throw new Error('Expected the keyword worker message handler')

  await receive({ data: { id: 1, kind: 'translations', keys: ['longhair', 'named', 'long', 'untranslated'] } } as MessageEvent)
  expect(post).toHaveBeenLastCalledWith({ id: 1, kind: 'translations', values: ['长发', '原名', null, null] })
  expect(build).not.toHaveBeenCalled()

  await receive({ data: { id: 2, kind: 'search', request: { query: 'longhair' } } } as MessageEvent)
  expect(post).toHaveBeenLastCalledWith({
    id: 2, kind: 'search', candidates: [expect.objectContaining({ canonical: 'long_hair', translation: '长发' })],
  })
  await receive({ data: { id: 3, kind: 'translations', keys: ['long_hair'] } } as MessageEvent)
  expect(post).toHaveBeenLastCalledWith({ id: 3, kind: 'translations', values: ['长发'] })
  expect(fetchDictionary).toHaveBeenCalledTimes(1)
  expect(build).toHaveBeenCalledTimes(1)
})

test('coalesces normalized lookups, caches hits and misses, and retries worker failures', async () => {
  const { exactKeywordTranslations, prepareKeywordLookup } = await import('./keywordIndex')
  const lookup = prepareKeywordLookup(dictionary)
  const messages: KeywordMessage[] = []
  class FakeWorker {
    onmessage?: (message: MessageEvent<KeywordReply>) => void
    postMessage(message: KeywordMessage) {
      messages.push(message)
      if (message.kind !== 'translations') throw new Error('Expected a direct lookup')
      const { id, keys } = message
      const reply: KeywordReply = id === 2
        ? { id, error: 'transient worker error' }
        : { id, kind: 'translations', values: exactKeywordTranslations(lookup, keys) }
      queueMicrotask(() => this.onmessage?.({ data: reply } as MessageEvent<KeywordReply>))
    }
  }
  vi.stubGlobal('Worker', FakeWorker)
  const { lookupKeywordTranslations } = await import('./keywordClient')
  const [first, second] = await Promise.all([
    lookupKeywordTranslations([' Long Hair ', 'unknown', '']),
    lookupKeywordTranslations(['long_hair', 'character_\\(series\\)', 'UNKNOWN']),
  ])
  expect([...first]).toEqual([[' Long Hair ', '长发'], ['unknown', null], ['', null]])
  expect([...second]).toEqual([['long_hair', '长发'], ['character_\\(series\\)', '角色'], ['UNKNOWN', null]])
  expect(messages).toEqual([{ id: 1, kind: 'translations', keys: ['long_hair', 'unknown', 'character_(series)'] }])
  expect([...(await lookupKeywordTranslations(['long hair', 'UNKNOWN']))]).toEqual([
    ['long hair', '长发'], ['UNKNOWN', null],
  ])
  expect(messages).toHaveLength(1)

  await expect(lookupKeywordTranslations(['longhair'])).rejects.toThrow('transient worker error')
  expect((await lookupKeywordTranslations(['longhair'])).get('longhair')).toBe('长发')
  expect(messages).toHaveLength(3)
})

test('decodes compact-v1 dictionaries, merges custom CSV overlays, and ranks exact Chinese matches first', async () => {
  const { buildKeywordIndex, decodeTagDictionary, mergeCustomTagEntries } = await import('./keywordIndex')
  const compact = {
    format: 'compact-v1' as const,
    revision: 'v1',
    categories: ['General', 'Artist', 'Copyright', 'Character', 'Meta', 'Unknown'],
    rows: [
      ['long_hair', 0, 6134076, ['长髪', 'longhair'], '长发', '从肩长到腰长的头发'],
      ['flandre_scarlet', 3, 62433, ['二小姐', '芙兰'], '芙兰朵露·斯卡雷特'],
      ['artist_a', 1, 200],
    ],
  }
  const decoded = decodeTagDictionary(compact)
  expect(decoded.entries).toHaveLength(3)
  expect(decoded.entries[0]).toMatchObject({
    canonical: 'long_hair',
    category: 'General',
    translation: '长发',
    wiki: '从肩长到腰长的头发',
  })
  expect(decoded.entries[2]).toMatchObject({ canonical: 'artist_a', category: 'Artist', aliases: [] })

  const merged = mergeCustomTagEntries(compact, {
    directory: 'user/prompt-ide/tags',
    revision: 'custom-1',
    files: [{ filename: 'custom.csv', entries: 2, skipped: 0, bytes: 64 }],
    entries: [
      { canonical: 'long hair', translation: '自定义长发', wiki: '本机覆写说明', aliases: ['超长发'] },
      { canonical: 'my_oc_tag', translation: '我的原创角色', category: 'Character', count: 5, aliases: ['OC角色'] },
    ],
  })
  const search = await buildKeywordIndex(merged)
  const [longMatch] = search({ query: '自定义长发' })
  expect(longMatch).toMatchObject({
    canonical: 'long_hair',
    translation: '自定义长发',
    wiki: '本机覆写说明',
  })
  expect(search({ query: '长发' })[0]?.canonical).toBe('long_hair')
  expect(search({ query: '二小姐' })[0]?.canonical).toBe('flandre_scarlet')
  expect(search({ query: '我的原创角色' })[0]).toMatchObject({ canonical: 'my_oc_tag', category: 'Character' })
})

test('syncs and hot-reloads custom tag overlays in keywordClient and worker', async () => {
  const { configureHttp } = await import('../../http')
  let overlayRevision = 'rev-a'
  let overlayTranslation = '测试热重载译名A'
  configureHttp(async () => Response.json({
    ok: true,
    data: {
      directory: 'ComfyUI/user/prompt-ide/tags',
      revision: overlayRevision,
      files: [{ filename: 'local.csv', entries: 1, skipped: 0, bytes: 32 }],
      entries: [{ canonical: 'long_hair', translation: overlayTranslation }],
    },
  }))

  const workerCommands: string[] = []
  let activeTranslation = '内置长发'
  class ReloadableWorker {
    onmessage?: (message: MessageEvent<KeywordReply>) => void
    postMessage(message: KeywordMessage) {
      workerCommands.push(message.kind)
      let reply: KeywordReply
      if (message.kind === 'set-custom') {
        activeTranslation = message.overlay?.entries[0]?.translation ?? '内置长发'
        reply = { id: message.id, kind: 'set-custom', revision: message.overlay?.revision ?? 'base', count: message.overlay?.entries.length ?? 0 }
      } else if (message.kind === 'translations') {
        reply = { id: message.id, kind: 'translations', values: message.keys.map((k) => (k === 'long_hair' ? activeTranslation : null)) }
      } else {
        reply = {
          id: message.id,
          kind: 'search',
          candidates: [{
            id: 'keyword:long_hair',
            canonical: 'long_hair',
            displayText: 'long_hair',
            translation: activeTranslation,
            category: 'General',
            source: { provider: 'keyword', upstreamRevision: overlayRevision },
          }],
        }
      }
      queueMicrotask(() => this.onmessage?.({ data: reply } as MessageEvent<KeywordReply>))
    }
  }
  vi.stubGlobal('Worker', ReloadableWorker)

  const { lookupKeywordTranslations, reloadCustomTagDictionary, searchKeywords } = await import('./keywordClient')
  const [first] = await searchKeywords({ query: 'long_hair' })
  expect(first?.translation).toBe('测试热重载译名A')
  expect((await lookupKeywordTranslations(['long_hair'])).get('long_hair')).toBe('测试热重载译名A')

  overlayRevision = 'rev-b'
  overlayTranslation = '测试热重载译名B'
  const reloaded = await reloadCustomTagDictionary()
  expect(reloaded.ok).toBe(true)
  expect((await lookupKeywordTranslations(['long_hair'])).get('long_hair')).toBe('测试热重载译名B')
  expect(workerCommands).toContain('set-custom')
})
