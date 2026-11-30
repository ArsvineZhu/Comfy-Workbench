import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freezeDocument, importRawPrompt } from '../document/compile'
import { flushWorkflowBindings, waitForWorkflowHydration } from '../document/registry'
import { configureHttp } from '../http'
import type { ComfyApp, ComfyGraph, ComfyHost, ComfyNode, ComfyWidget } from './host'
import { bindPromptNode, configureNodeBinding } from './nodeBinding'

const timestamp = '2026-11-30T10:00:00Z'

function makeFreeze(positive: string, negative = 'bad anatomy') {
  const newId = () => crypto.randomUUID()
  return freezeDocument(
    importRawPrompt(
      {
        positive,
        negative,
        origin: { positive: { kind: 'manual' }, negative: { kind: 'manual' } },
      },
      { documentId: newId(), title: 'Binding Spec', newId },
    ),
    { freezeId: newId(), createdAt: timestamp },
  )
}

function makeMockNode(id: number, positive: string, negative: string, documentJson?: string): ComfyNode {
  const widgets: ComfyWidget[] = [
    { name: 'positive', type: 'STRING', value: positive },
    { name: 'negative', type: 'STRING', value: negative },
  ]
  if (documentJson !== undefined) {
    widgets.push({ name: 'document_json', type: 'STRING', value: documentJson })
  }
  return {
    id,
    type: 'PromptIDE',
    comfyClass: 'PromptIDE',
    widgets,
    addWidget(type, name, value, callback, options) {
      const widget: ComfyWidget = { type, name, value, callback, options }
      widgets.push(widget)
      return widget
    },
    addDOMWidget(name, type, element, options) {
      const widget: ComfyWidget = { name, type, value: '', element, options }
      widgets.push(widget)
      return widget
    },
  }
}

function makeMockHost(workflowId: string, nodes: ComfyNode[]): ComfyHost {
  const graph: ComfyGraph = {
    id: workflowId,
    nodes,
    getNodeById(targetId) {
      return nodes.find(entry => String(entry.id) === String(targetId)) ?? null
    },
  }
  for (const node of nodes) node.graph = graph

  const app: ComfyApp = {
    graph,
    rootGraph: graph,
    extensionManager: {
      registerSidebarTab() {},
    },
    registerExtension() {},
    async queuePrompt() { return {} },
    async graphToPrompt() { return { output: {}, workflow: { nodes: [] } } },
    async loadGraphData() {},
  }

  return {
    app,
    api: Object.assign(new EventTarget(), {
      async fetchApi() { return new Response('{}') },
      apiURL(path: string) { return path },
      async queuePrompt() { return { prompt_id: 'stub' } },
    }),
    widgets: {
      STRING(node, name, inputSpec) {
        const defaultValue = typeof inputSpec[1]?.default === 'string' ? inputSpec[1].default : ''
        const widget: ComfyWidget = { name, type: 'STRING', value: defaultValue }
        node.widgets ??= []
        node.widgets.push(widget)
        return { widget }
      },
    },
  }
}

describe('PromptIDE external binding and serialize scrubbing', () => {
  beforeEach(() => {
    vi.stubGlobal('document', {
      createElement: () => ({
        className: '',
        textContent: '',
        append() {},
      }),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('scrubs inline prompt widgets and document_json during serialization', () => {
    const workflowId = crypto.randomUUID()
    const freeze = makeFreeze('live positive')
    const node = makeMockNode(97, freeze.positive, freeze.negative, JSON.stringify(freeze))
    const host = makeMockHost(workflowId, [node])
    configureNodeBinding(host, () => {})
    configureHttp(async () => Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'missing', retryable: false } }, { status: 404 }))

    const dispose = bindPromptNode(node, { workflowId, nodeLocatorId: '97' })
    const serialized: Record<string, unknown> = {
      id: 97,
      type: 'PromptIDE',
      widgets_values: [freeze.positive, freeze.negative, JSON.stringify(freeze)],
      widgets_values_named: { positive: freeze.positive, negative: freeze.negative, document_json: JSON.stringify(freeze) },
    }
    node.onSerialize?.(serialized)

    expect(serialized.widgets_values).toEqual(['', ''])
    expect(serialized.widgets_values_named).toEqual({ positive: '', negative: '' })
    const docWidget = node.widgets?.find(widget => widget.name === 'document_json')
    expect(docWidget?.serialize).toBe(false)
    expect(docWidget?.value).toBe('')
    dispose()
  })

  it('hydrates an empty PromptIDE node from external binding storage', async () => {
    const workflowId = crypto.randomUUID()
    const storedFreeze = makeFreeze('hydrated positive', 'hydrated negative')
    const putCalls: unknown[] = []
    configureHttp(async (requestPath, init) => {
      if (init?.method === 'PUT' && requestPath === '/prompt-ide/bindings') {
        putCalls.push(JSON.parse(String(init.body)))
        return Response.json({ ok: true, data: {} })
      }
      if (requestPath.startsWith('/prompt-ide/bindings?')) {
        return Response.json({
          ok: true,
          data: {
            workflowId,
            nodeLocatorId: '97',
            freeze: storedFreeze,
            savedWorkId: null,
            savedRevision: null,
            revision: 'rev-1',
            updatedAt: timestamp,
          },
        })
      }
      return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'missing', retryable: false } }, { status: 404 })
    })

    const node = makeMockNode(97, '', '')
    const host = makeMockHost(workflowId, [node])
    configureNodeBinding(host, () => {})

    const dispose = bindPromptNode(node, { workflowId, nodeLocatorId: '97' })
    await waitForWorkflowHydration(workflowId)
    await flushWorkflowBindings(workflowId)

    expect(node.widgets?.find(widget => widget.name === 'positive')?.value).toBe(storedFreeze.positive)
    expect(node.widgets?.find(widget => widget.name === 'negative')?.value).toBe(storedFreeze.negative)
    expect(node.widgets?.find(widget => widget.name === 'document_json')?.value).toBe('')
    expect(putCalls).toHaveLength(0)
    dispose()
  })

  it('migrates a legacy inline PromptIDE node to external binding and clears document_json', async () => {
    const workflowId = crypto.randomUUID()
    const legacyFreeze = makeFreeze('legacy inline positive')
    const putCalls: Array<Record<string, unknown>> = []
    configureHttp(async (requestPath, init) => {
      if (init?.method === 'PUT' && requestPath === '/prompt-ide/bindings') {
        putCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return Response.json({
          ok: true,
          data: {
            workflowId,
            nodeLocatorId: '97',
            freeze: legacyFreeze,
            savedWorkId: null,
            savedRevision: null,
            revision: 'rev-migrated',
            updatedAt: timestamp,
          },
        })
      }
      return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'missing', retryable: false } }, { status: 404 })
    })

    const node = makeMockNode(97, legacyFreeze.positive, legacyFreeze.negative, JSON.stringify(legacyFreeze))
    const host = makeMockHost(workflowId, [node])
    configureNodeBinding(host, () => {})

    const dispose = bindPromptNode(node, { workflowId, nodeLocatorId: '97' })
    await flushWorkflowBindings(workflowId)

    expect(node.widgets?.find(widget => widget.name === 'document_json')?.value).toBe('')
    expect(putCalls).toHaveLength(1)
    expect(putCalls[0]?.workflowId).toBe(workflowId)
    expect(putCalls[0]?.nodeLocatorId).toBe('97')
    expect(putCalls[0]?.freeze).toEqual(legacyFreeze)
    dispose()
  })
})
