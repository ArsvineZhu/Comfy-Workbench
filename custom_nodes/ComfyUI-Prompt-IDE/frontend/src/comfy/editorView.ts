import { createApp, h, markRaw, shallowRef } from 'vue'
import type { DocumentStore } from '../../../contracts/document'
import { activateDocument, subscribeBinding } from '../document/registry'
import PromptIDEPanel from '../editor/PromptIDEPanel.vue'
import { applyTheme } from '../ui/theme'
import { appLayoutRoot, findAppRunControl, triggerAppRunControl } from './appMode'
import type { ComfyHost, ComfyNode } from './host'
import { bindPromptNode, bindingError, editorBinding } from './nodeBinding'
import { locateNode, promptNodes, rootGraph } from './workflowIdentity'

const preferred = new Map<string, string>()

export function preferNode(host: ComfyHost, node: ComfyNode) {
  const binding = editorBinding(node)
  preferred.set(String(rootGraph(host.app).id), binding.nodeLocatorId)
}

function selectedNode(host: ComfyHost): ComfyNode | undefined {
  const { app } = host
  const root = rootGraph(app)
  const nodes = promptNodes(root)
  const selected = Object.values(app.canvas?.selected_nodes ?? {}).find(node => nodes.includes(node))
  const locator = preferred.get(String(root.id))
  const preferredNode = locator ? locateNode(root, locator) : null
  return (preferredNode && nodes.includes(preferredNode) ? preferredNode : undefined) ?? selected ?? nodes[0]
}

type EditorOptions = { node?: ComfyNode; surface?: 'app'; closeEditor?: () => void }

export function mountEditor(
  container: HTMLElement, host: ComfyHost, expanded: boolean,
  openEditor: (node?: ComfyNode) => void, options: EditorOptions = {},
): () => void {
  const active = shallowRef<ComfyNode>()
  const store = shallowRef<DocumentStore>()
  const problem = shallowRef<string>()
  const available = shallowRef<ComfyNode[]>([])
  const addError = shallowRef('')
  const nativeRun = shallowRef<HTMLElement>()
  let unsubscribe = () => {}

  applyTheme(container)

  function refresh(node = selectedNode(host), force = false) {
    nativeRun.value = options.surface === 'app' ? findAppRunControl(container) : undefined
    const nodes = promptNodes(rootGraph(host.app))
    if (nodes.length !== available.value.length || nodes.some((item, index) => item !== available.value[index]))
      available.value = nodes
    if (node === active.value && !force) return
    unsubscribe()
    unsubscribe = () => {}
    active.value = node
    store.value = undefined
    problem.value = undefined
    if (!node) return
    const binding = editorBinding(node)
    bindPromptNode(node, binding)
    problem.value = bindingError(node)
    if (problem.value) return
    const activate = (next: DocumentStore) => { store.value = markRaw(next) }
    activate(activateDocument(binding))
    unsubscribe = subscribeBinding(binding, activate)
  }

  function addPromptNode() {
    const graph = rootGraph(host.app)
    const liteGraph = (window as Window & { LiteGraph?: { createNode(type: string): ComfyNode | null } }).LiteGraph
    try {
      const node = liteGraph?.createNode('PromptIDE')
      if (!node || !graph.add) throw new Error('无法添加提示词节点。请检查 Prompt IDE 是否已加载。')
      const y = Math.max(0, ...graph.nodes.map(item => (item.pos?.[1] ?? 0) + (item.size?.[1] ?? 0)))
      node.setPos?.(50, y + 60)
      graph.beforeChange?.()
      try { graph.add(node) }
      finally { graph.afterChange?.() }
      preferNode(host, node)
      addError.value = ''
      refresh(node)
    } catch (error) {
      addError.value = error instanceof Error ? error.message : '无法添加提示词节点。'
    }
  }

  refresh(options.node)
  let scheduledRefresh = false
  const scheduleRefresh = () => {
    if (scheduledRefresh) return
    scheduledRefresh = true
    requestAnimationFrame(() => {
      scheduledRefresh = false
      refresh()
    })
  }
  const canvasRoot = typeof document !== 'undefined' ? (appLayoutRoot(container) ?? document.body) : null
  const observer = typeof MutationObserver !== 'undefined' && canvasRoot
    ? new MutationObserver((mutations) => {
      if (mutations.some(({ target }) => !container.contains(target))) scheduleRefresh()
    })
    : null
  observer?.observe(canvasRoot!, { childList: true, subtree: true })
  const onCanvasPointerOrFocus = () => scheduleRefresh()
  if (typeof window !== 'undefined') {
    window.addEventListener('pointerup', onCanvasPointerOrFocus, true)
    window.addEventListener('focus', onCanvasPointerOrFocus, true)
  }
  const graphChangedEvents = ['executed', 'execution_start', 'graphChanged']
  for (const eventName of graphChangedEvents) {
    host.api.addEventListener?.(eventName, onCanvasPointerOrFocus)
  }
  const ui = createApp({
    render() {
      return h('div', { class: 'prompt-ide' }, [
        !store.value && options.closeEditor ? h('button', {
          type: 'button', class: 'prompt-ide-close', onClick: options.closeEditor,
        }, '关闭') : null,
        available.value.length > 1 ? h('label', { class: 'prompt-ide-binding' }, [
          '提示词节点',
          h('select', {
            value: active.value && editorBinding(active.value).nodeLocatorId,
            onChange(event: Event) {
              const root = rootGraph(host.app)
              const locator = (event.target as HTMLSelectElement).value
              preferred.set(String(root.id), locator)
              refresh(locateNode(root, locator) ?? undefined, true)
            },
          }, available.value.map(node => {
            const { nodeLocatorId } = editorBinding(node)
            return h('option', { value: nodeLocatorId }, `${node.title ?? 'Prompt IDE'} · ${nodeLocatorId}`)
          })),
        ]) : null,
        problem.value ? h('div', { class: 'prompt-ide-problem', role: 'alert' }, [
          h('p', problem.value),
          h('button', {
            type: 'button',
            onClick: () => {
              const node = active.value
              if (!node) return
              bindPromptNode(node, editorBinding(node), true)
              refresh(node, true)
            },
          }, '从节点正负原文重新打开'),
        ]) : null,
        store.value ? h(PromptIDEPanel, {
          key: `${store.value.session.binding.nodeLocatorId}/${store.value.session.binding.workflowId}`,
          store: store.value,
          expanded,
          surface: options.surface,
          closeEditor: options.closeEditor,
          showGenerate: !nativeRun.value || Boolean(container.closest('[data-prompt-ide-app-layout="mobile"]')),
          openEditor: () => openEditor(active.value),
          onRequestGenerate: () => {
            if (!(options.surface === 'app' && triggerAppRunControl(container))) {
              void host.app.queuePrompt(0, 1)
            }
          },
        }) : problem.value ? null : h('section', { class: 'prompt-ide-app-empty' }, [
          h('h2', '提示词'),
          h('p', '添加提示词节点后，可以在这里写正面和负面提示词。生成前，在节点图中连接它与提示词编码节点。'),
          h('button', { type: 'button', onClick: addPromptNode }, '添加提示词节点'),
          addError.value ? h('p', { role: 'alert' }, addError.value) : null,
        ]),
      ])
    },
  })
  ui.mount(container)
  return () => {
    observer?.disconnect()
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerup', onCanvasPointerOrFocus, true)
      window.removeEventListener('focus', onCanvasPointerOrFocus, true)
    }
    for (const eventName of graphChangedEvents) {
      host.api.removeEventListener?.(eventName, onCanvasPointerOrFocus)
    }
    unsubscribe()
    ui.unmount()
  }
}
