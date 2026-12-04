import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import type { ImageCandidate, ModelCandidate } from '../../../../contracts/integrations'
import type { HostInputValue, HostTarget } from '../../../../contracts/host'
import { freezeDocument, importRawPrompt } from '../../document/compile'
import { createDocumentStore } from '../../document/store'
import fixture from '../../../../fixtures/prompt-document.json'
import { applyModelSelection, applyReference, type IntegrationHostInputs } from '../applySelection'
import { toItemDraft } from '../candidates'
import { useIntegrations } from '../useIntegrations'
import { buildKeywordIndex } from '../keyword/keywordIndex'
import dictionary from '../keyword/data/tags.json'
import { getModelDetails, listModels } from '../loraManager/loraManagerClient'
import { resolveModelInput } from '../loraManager/modelBinding'
import { decodeGeneration } from '../majoor/generationMetadata'
import { decodeMajoorResult } from '../majoor/majoorClient'
import { configureHttp } from '../../http'

const image: ImageCandidate = {
  provider: 'majoor', name: 'test.png', id: 1,
  file: { filename: 'test.png', subfolder: '', type: 'output' },
  previewUrl: '/preview', thumbnailUrl: '/thumb', tags: [], hasWorkflow: true,
}
const model: ModelCandidate = {
  provider: 'lora-manager', kind: 'lora', id: 'lora:C:/models/styles/test.safetensors',
  name: 'test', fileName: 'test.safetensors', folder: 'styles', filePath: 'C:/models/styles/test.safetensors',
  relativePath: 'styles/test.safetensors', tags: [], triggerWords: ['Test_Trigger'], favorite: false,
}
const loader: HostTarget = { workflowId: 'flow', nodeLocatorId: '1', expectedNodeType: 'LoraLoader', inputName: 'lora_name' }
const primitive: HostTarget = { workflowId: 'flow', nodeLocatorId: '2', expectedNodeType: 'PrimitiveFloat', inputName: 'value' }

describe('keyword and candidates', () => {
  let search: Awaited<ReturnType<typeof buildKeywordIndex>>
  beforeAll(async () => {
    search = await buildKeywordIndex(dictionary as Parameters<typeof buildKeywordIndex>[0])
  }, 30_000)

  test('preserves canonical names and exact aliases while searching the real bilingual dictionary', () => {
    const [alias] = search({ query: 'longhair' })
    if (!alias) throw new Error('Expected alias candidate')
    expect(alias).toMatchObject({ canonical: 'long_hair', aliasFrom: 'longhair', translation: '长发' })
    expect(search({ query: '长发' }).map((item) => item.canonical)).toContain('long_hair')
    expect(search({ query: 'long_hair' })[0]?.canonical).toBe('long_hair')
    expect(search({ query: 'long_hair', categories: ['Meta'] }).every((item) => item.category === 'Meta')).toBe(true)
    const canonical = 'Artist_Name\\(A\\)'
    expect(toItemDraft({ candidate: { ...alias, canonical } }).raw).toBe(canonical)
    expect(toItemDraft({ candidate: alias, insertionText: 'edited raw' }).raw).toBe('edited raw')
  })
})

describe('same-origin adapters', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    configureHttp((input, init) => fetch(input, init))
  })
  test('checks Majoor business errors and preserves full prompts across sampling stages', () => {
    expect(decodeMajoorResult({ ok: true, status: 200 }, {
      ok: false, code: 'RATE_LIMITED', meta: { retry_after: 8 },
    })).toMatchObject({ ok: false, error: { code: 'UPSTREAM_RATE_LIMITED', details: { retryAfter: 8 } } })
    const positive = 'long prompt '.repeat(55) + '\r\nending'
    const metadata = decodeGeneration(image, {
      positive_prompt: positive.slice(0, 250),
      geninfo: { positive: { value: positive }, negative: { value: 'NEGATIVE' } },
      prompt: {
        1: { inputs: { text: 'POSITIVE_2' } },
        2: { inputs: { text: 'NEGATIVE_2' } },
        3: { inputs: { positive: ['1', 0], negative: ['2', 0] } },
      },
    })
    expect(metadata.promptPairs).toEqual([
      { label: '主要提示词', positive, negative: 'NEGATIVE' },
      { label: '采样节点 3', positive: 'POSITIVE_2', negative: 'NEGATIVE_2', sourceNodeId: '3' },
    ])
  })

  test('uses the selected exact model path, retaining extension and trigger words without metadata', async () => {
    const fetch = vi.fn(async (path: string) => path.includes('/list?')
      ? Response.json({
        items: ['styles', 'characters'].map((folder) => ({
          file_name: 'test', file_path: `C:/models/${folder}/test.safetensors`,
          folder, civitai: { trainedWords: [folder] },
        })),
        page: 1, page_size: 40, total: 2, total_pages: 1,
      })
      : Response.json({ success: false, error: 'No CivitAI metadata' }, { status: 404 }))
    configureHttp(fetch)
    const page = await listModels({ kind: 'lora', query: 'test', page: 1, pageSize: 40 })
    if (!page.ok) throw new Error(page.error.message)
    const picked = page.data.items[1]
    if (!picked) throw new Error('Expected model candidate')
    expect(resolveModelInput(picked, ['styles\\test.safetensors', 'characters\\test.safetensors']))
      .toEqual({ ok: true, data: { value: 'characters\\test.safetensors' } })
    expect(resolveModelInput(picked, ['test.safetensors']).ok).toBe(false)
    expect(await getModelDetails(picked)).toMatchObject({ ok: true, data: { triggerWords: ['characters'] } })
    const detailCallUrl = fetch.mock.calls[1]?.[0]
    if (!detailCallUrl) throw new Error('Expected model detail request')
    expect(new URL(detailCallUrl, 'http://localhost').searchParams.get('file_path'))
      .toBe('C:/models/characters/test.safetensors')
  })
})

function documentAndHost() {
  const values = new Map<string, HostInputValue>([['lora_name', 'old.safetensors'], ['value', .75], ['image', 'old.png']])
  const changed = vi.fn<(target: HostTarget, value: HostInputValue) => void>()
  const host: IntegrationHostInputs = {
    options: () => ['old.safetensors', 'styles\\test.safetensors'],
    readHostInput: (target) => values.get(target.inputName)!,
    validateHostInput: () => {},
    applyHostInput: (target, value) => {
      values.set(target.inputName, value)
      changed(target, value)
    },
  }
  const frozen = freezeDocument(fixture as Parameters<typeof freezeDocument>[0], {
    freezeId: crypto.randomUUID(), createdAt: new Date().toISOString(),
  })
  const binding = { workflowId: 'flow', nodeLocatorId: 'prompt' }
  const store = createDocumentStore(frozen, null, binding, host)
  const block = store.session.document.blocks.find((block) => block.kind === 'local')
  if (!block) throw new Error('Expected local fixture group')
  const group = block.content.groups[0]
  if (!group) throw new Error('Expected group in local fixture')
  const insertTarget = { instanceId: block.id, groupId: group.id, polarity: 'positive' as const, runId: null, afterItemId: null }
  return { values, changed, host, store, insertTarget }
}

describe('combined application', () => {
  test('applies the file, actual weight owner, and verbatim trigger in one undo', () => {
    const { values, host, store, insertTarget } = documentAndHost()
    const initial = store.session.frozen.positive
    const selection = { model, target: loader, insertTarget, words: model.triggerWords, weights: [{ target: primitive, value: .9 }] }
    expect(applyModelSelection(store, host, selection).ok).toBe(true)
    expect(values.get('lora_name')).toBe('styles\\test.safetensors')
    expect(values.get('value')).toBe(.9)
    expect(store.session.frozen.positive).toContain('Test_Trigger')
    expect(store.session.past).toHaveLength(1)
    expect(store.undo().ok).toBe(true)
    expect(values.get('lora_name')).toBe('old.safetensors')
    expect(values.get('value')).toBe(.75)
    expect(store.session.frozen.positive).toBe(initial)
  })

  test('rolls back both host fields and the unchanged document when the weight widget fails', () => {
    const { values, changed, host, store, insertTarget } = documentAndHost()
    const initial = store.session.frozen
    changed.mockImplementation((target, value) => {
      if (target.inputName === 'value' && value === .9) throw new Error('Callback failed')
    })
    const result = applyModelSelection(store, host, {
      model, target: loader, insertTarget, words: model.triggerWords, weights: [{ target: primitive, value: .9 }],
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'HOST_WRITE_FAILED' } })
    expect(values.get('lora_name')).toBe('old.safetensors')
    expect(values.get('value')).toBe(.75)
    expect(store.session.frozen).toBe(initial)
    expect(store.session.past).toHaveLength(0)
  })

  test('uses the renamed staged file and restores the old image reference on undo', async () => {
    const { values, host, store } = documentAndHost()
    const fetch = vi.fn(async (path: string) => path.endsWith('/bootstrap-token')
      ? Response.json({ ok: true, data: { token: 'temporary-token' } })
      : Response.json({ ok: true, data: { staged: [{ name: 'test_1.png', subfolder: 'prompt-ide' }], errors: [] } }))
    configureHttp(fetch)
    const target = { ...loader, expectedNodeType: 'LoadImage', inputName: 'image' }
    expect(await applyReference(image, target, store, host)).toMatchObject({
      ok: true, data: { widgetValue: 'prompt-ide/test_1.png [input]' },
    })
    expect(values.get('image')).toBe('prompt-ide/test_1.png [input]')
    expect(store.undo().ok).toBe(true)
    expect(values.get('image')).toBe('old.png')
  })

  test('inserts grouped scene tags with auto-created preset groups, deduplication, and single-step undo', () => {
    const emptyDoc = importRawPrompt(
      { positive: '', negative: '', origin: { positive: { kind: 'manual' }, negative: { kind: 'manual' } } },
      { documentId: crypto.randomUUID(), title: 'scene-test', newId: () => crypto.randomUUID() },
    )
    const frozen = freezeDocument(emptyDoc, { freezeId: crypto.randomUUID(), createdAt: new Date().toISOString() })
    const store = createDocumentStore(frozen, null, { workflowId: 'flow', nodeLocatorId: '97' })
    const actions = useIntegrations(store)

    const makeSel = (canonical: string) => ({
      candidate: {
        id: `scene-to-tags:${canonical}`,
        canonical,
        displayText: canonical,
        category: 'General' as const,
        source: { provider: 'scene-to-tags' as const, upstreamRevision: 'offline' },
      },
    })

    const first = actions.insertGroupedCandidates([
      { groupKey: 'wardrobe', polarity: 'positive', selections: [makeSel('barefoot'), makeSel('barefoot')] },
      { groupKey: 'subject', polarity: 'positive', selections: [makeSel('1girl')] },
      { groupKey: 'style-quality', polarity: 'negative', selections: [makeSel('blurry')] },
    ])
    expect(first).toEqual({ ok: true, data: { inserted: 3, createdGroups: 3 } })
    expect(store.session.frozen.positive).toBe('1girl\nbarefoot')
    expect(store.session.frozen.negative).toBe('blurry')

    const second = actions.insertGroupedCandidates([
      { groupKey: 'subject', polarity: 'positive', selections: [makeSel('1girl'), makeSel('solo')] },
    ])
    expect(second).toEqual({ ok: true, data: { inserted: 1, createdGroups: 0 } })
    expect(store.session.frozen.positive).toBe('1girl, solo\nbarefoot')

    expect(store.undo().ok).toBe(true)
    expect(store.session.frozen.positive).toBe('1girl\nbarefoot')
    expect(store.undo().ok).toBe(true)
    expect(store.session.frozen.positive).toBe('')
    expect(store.session.frozen.negative).toBe('')
  })
})
