import type { EditorBinding, FrozenPromptDocument } from '../../../contracts/document'
import type { DocumentStore } from '../document/types'
import { importRawPrompt, freezeDocument } from '../document/compile'
import {
  activateDocument, currentStoreForBinding, frozenForBinding, hydrateBinding,
  isHydratedBindingStore, isStarterBindingStore, openFrozenDocument, scheduleBindingSync, subscribeBinding,
} from '../document/registry'
import { scrubSerializedPromptNode } from './freezeWidgets'
import type { ComfyHost, ComfyNode, ComfyWidget } from './host'
import { locateNode, locatorForNode, promptNodes, rootGraph } from './workflowIdentity'

type NodeEditor = { binding: EditorBinding; dispose: () => void }
type WidgetSet = { positive: ComfyWidget; negative: ComfyWidget; summary: HTMLElement }
const bindings = new WeakMap<ComfyNode, NodeEditor>()
const summaries = new WeakMap<ComfyNode, HTMLElement>()
const loadErrors = new WeakMap<ComfyNode, string>()
let host: ComfyHost
let openEditor: (node: ComfyNode) => void

export function configureNodeBinding(comfy: ComfyHost, open: (node: ComfyNode) => void) {
  host = comfy
  openEditor = open
}

export function editorBinding(node: ComfyNode): EditorBinding {
  const root = rootGraph(host.app)
  return { workflowId: String(root.id), nodeLocatorId: locatorForNode(root, node) }
}

export function bindingError(node: ComfyNode) { return loadErrors.get(node) }

export function installPromptWidgets(node: ComfyNode) {
  if (summaries.has(node) || (node.comfyClass ?? node.type) !== 'PromptIDE') return
  const prevSerialize = node.onSerialize
  node.onSerialize = function (serialized) {
    prevSerialize?.call(this, serialized)
    scrubSerializedPromptNode(serialized)
  }

  const summary = document.createElement('div')
  summary.className = 'prompt-ide-node-summary'
  const summaryWidget = node.addDOMWidget('prompt_ide_summary', 'prompt-ide', summary, { serialize: false })
  summaryWidget.serialize = false
  summaryWidget.options = { ...summaryWidget.options, serialize: false }
  summaries.set(node, summary)
  const button = node.addWidget('button', '编辑提示词', '', () => openEditor(node), { serialize: false })
  button.serialize = false
  const removed = node.onRemoved
  node.onRemoved = function(...args) {
    removed?.apply(this, args)
    queueMicrotask(() => {
      const current = bindings.get(node)
      if (current && !isCurrent(node, current.binding)) current.dispose()
    })
  }
}

function widgetsFor(node: ComfyNode): WidgetSet {
  const widgets = node.widgets ?? []
  const positive = widgets.find(widget => widget.name === 'positive')
  const negative = widgets.find(widget => widget.name === 'negative')
  const summary = summaries.get(node)
  if (!positive || !negative || !summary)
    throw new Error('Prompt IDE 节点缺少提示词控件。')
  return { positive, negative, summary }
}

export function applyFrozenDocument(node: ComfyNode, freeze: FrozenPromptDocument) {
  const widgets = widgetsFor(node)
  widgets.positive.value = freeze.positive
  widgets.negative.value = freeze.negative
  widgets.positive.hidden = true
  widgets.negative.hidden = true
  widgets.summary.textContent = ''
  const title = document.createElement('strong')
  title.textContent = freeze.document.title
  widgets.summary.append(title)
  for (const [label, value] of [['正面', freeze.positive], ['负面', freeze.negative]]) {
    const line = document.createElement('div')
    line.textContent = `${label}　${value}`
    widgets.summary.append(line)
  }
  node.setDirtyCanvas?.(true, true)
}

function importWidgetText(node: ComfyNode, binding: EditorBinding) {
  const { positive, negative } = widgetsFor(node)
  const newId = () => crypto.randomUUID()
  const origin = { kind: 'import' as const, source: 'workflow', workflowId: binding.workflowId, nodeId: binding.nodeLocatorId }
  return freezeDocument(importRawPrompt({
    positive: String(positive.value ?? ''), negative: String(negative.value ?? ''),
    origin: { positive: { ...origin, field: 'positive' }, negative: { ...origin, field: 'negative' } },
  }, { documentId: newId(), title: '未命名作品', newId }),
  { freezeId: newId(), createdAt: new Date().toISOString() })
}

function isCurrent(node: ComfyNode, binding: EditorBinding) {
  const root = rootGraph(host.app)
  return root.id === binding.workflowId && locateNode(root, binding.nodeLocatorId) === node
}

function duplicateFreeze(node: ComfyNode, freeze: FrozenPromptDocument) {
  const root = rootGraph(host.app)
  const nodes = promptNodes(root)
  return nodes.slice(0, nodes.indexOf(node)).some(other => {
    const otherDoc = frozenForBinding({ workflowId: String(root.id), nodeLocatorId: locatorForNode(root, other) })
    return otherDoc?.document.id === freeze.document.id
  })
}

export function bindPromptNode(node: ComfyNode, binding: EditorBinding, recover = false): () => void {
  installPromptWidgets(node)
  const previous = bindings.get(node)
  if (previous && previous.binding.workflowId === binding.workflowId && previous.binding.nodeLocatorId === binding.nodeLocatorId)
    return previous.dispose
  previous?.dispose()

  const { positive, negative } = widgetsFor(node)
  const existing = recover ? undefined : currentStoreForBinding(binding)
  let store: DocumentStore
  let shouldHydrate = false
  let shouldSyncImmediate = false

  if (existing) {
    store = existing
  } else {
    const rawPos = String(positive.value ?? '')
    const rawNeg = String(negative.value ?? '')
    if (rawPos.length > 0 || rawNeg.length > 0) {
      let freeze = importWidgetText(node, binding)
      if (duplicateFreeze(node, freeze)) {
        freeze = freezeDocument({ ...freeze.document, id: crypto.randomUUID() },
          { freezeId: crypto.randomUUID(), createdAt: new Date().toISOString() })
      }
      store = openFrozenDocument(freeze, 'workflow', binding)
      shouldSyncImmediate = true
    } else {
      store = activateDocument(binding)
      shouldHydrate = true
    }
  }

  loadErrors.delete(node)
  let detachSession = () => {}
  const publish = (frozen: FrozenPromptDocument) => {
    if (isCurrent(node, binding)) applyFrozenDocument(node, frozen)
  }
  function attach(current: DocumentStore, initialAttach = false) {
    detachSession()
    publish(current.session.frozen)
    let lastFreezeId = current.session.frozen.freezeId
    let lastSavedRev = current.session.saved?.revision
    if (!initialAttach && !isHydratedBindingStore(current) && !isStarterBindingStore(current)) {
      scheduleBindingSync(binding, current, true)
    }
    detachSession = current.subscribe((nextSession) => {
      const { frozen, saved } = nextSession
      if (frozen.freezeId === lastFreezeId && saved?.revision === lastSavedRev) return
      const savedChanged = saved?.revision !== lastSavedRev
      lastFreezeId = frozen.freezeId
      lastSavedRev = saved?.revision
      publish(frozen)
      scheduleBindingSync(binding, current, savedChanged)
    })
  }
  const detachBinding = subscribeBinding(binding, nextStore => attach(nextStore, false))
  attach(store, true)
  if (shouldSyncImmediate) scheduleBindingSync(binding, store, true)
  if (shouldHydrate) void hydrateBinding(binding, store)
  const dispose = () => {
    detachBinding()
    detachSession()
    bindings.delete(node)
  }
  bindings.set(node, { binding, dispose })
  return dispose
}
