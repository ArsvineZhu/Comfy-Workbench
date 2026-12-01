import type { ComfyGraph, ComfyHost, ComfyNode } from './host'
import { mountSidebar, openEditorForActiveBinding } from './panel'
import { configureEditorHost } from '../document/registry'
import { flushDraft } from '../document/drafts'
import { configureLibraryPersistence } from '../document/persistence'
import { configureIntegrations } from '../integrations/useIntegrations'
import { indexOutputFiles, probeMajoor } from '../integrations/majoor/majoorClient'
import { libraryClient } from '../library/client'
import { bindPromptNode, configureNodeBinding, editorBinding, installPromptWidgets } from './nodeBinding'
import { configureHostInputs, hostInputs } from './hostInputs'
import { configureWorkflowControls, roleTargets } from './roleBindings'
import { promptNodes, rootGraph } from './workflowIdentity'
import { installQueueAdapter } from './queue'
import { connectRunEvents, onExecutedOutputs } from './history'
import { installApplicationEditor } from './appMode'
import { includeExistingNestedImages } from './loadImageChoices'
import { followHostTheme } from '../ui/theme'

function clearLinkedClipText(root: ComfyGraph) {
  const graphs = [root, ...(root.subgraphs?.values() ?? [])]
  for (const graph of graphs) {
    for (const node of graph.nodes) {
      if (node.type === 'CLIPTextEncode') {
        const linked = node.inputs?.some(slot => slot.name === 'text' && slot.link != null)
        const textWidget = node.widgets?.find(widget => widget.name === 'text')
        if (linked && textWidget && textWidget.value !== '') {
          textWidget.value = ''
          node.setDirtyCanvas?.(true, false)
        }
        continue
      }
      if (root.subgraphs?.has(node.type)) {
        for (const slot of node.inputs ?? []) {
          if ((slot.name === 'text' || slot.name === 'text_1') && slot.link != null) {
            const proxy = node.widgets?.find(widget => widget.name === slot.widget?.name || widget.name === slot.name)
            if (proxy && proxy.value !== '') {
              proxy.value = ''
              node.setDirtyCanvas?.(true, false)
            }
          }
        }
      }
    }
  }
}

export function registerPromptIDE(host: ComfyHost) {
  const { app, api } = host
  const open = (node?: ComfyNode) => openEditorForActiveBinding(host, node)
  configureLibraryPersistence(libraryClient)
  configureNodeBinding(host, open)
  configureHostInputs(app)
  configureEditorHost(hostInputs)
  configureIntegrations({
    hostInputs,
    targets: store => roleTargets(app, store),
    async loadWorkflow(workflow, store) {
      const binding = store.session.binding
      await flushDraft(binding)
      if (rootGraph(app).id !== binding.workflowId) throw new Error('当前工作流已切换。')
      await app.loadGraphData(workflow)
    },
    assetUrl: path => api.apiURL(path),
  })
  let configuring = false
  let application: ReturnType<typeof installApplicationEditor> | undefined
  const bind = (node: ComfyNode) => {
    if (node.graph && (node.comfyClass ?? node.type) === 'PromptIDE')
      bindPromptNode(node, editorBinding(node))
  }
  app.registerExtension({
    name: 'PromptIDE',
    setup() {
      followHostTheme()
      installQueueAdapter(host)
      connectRunEvents(api)
      onExecutedOutputs(async (files) => {
        if ((await probeMajoor()).state === 'ready') await indexOutputFiles(files)
      })
      application = installApplicationEditor(host)
      let unmount: (() => void) | undefined
      app.extensionManager.registerSidebarTab({
        id: 'prompt-ide',
        title: 'Prompt IDE',
        tooltip: 'Prompt IDE',
        icon: 'pi pi-pencil',
        type: 'custom',
        render(container) {
          unmount?.()
          unmount = mountSidebar(container, host)
        },
        destroy() {
          unmount?.()
          unmount = undefined
        },
      })
    },
    nodeCreated(node) {
      if ((node.comfyClass ?? node.type) !== 'PromptIDE') return
      installPromptWidgets(node)
      const added = node.onAdded
      node.onAdded = function(...args) {
        added?.apply(this, args)
        if (!configuring) bind(node)
      }
    },
    loadedGraphNode(node) { installPromptWidgets(node) },
    beforeConfigureGraph() { configuring = true },
    async afterConfigureGraph() {
      configuring = false
      const graph = rootGraph(app)
      const promptIdeExtra = graph.extra?.prompt_ide
      if (promptIdeExtra && typeof promptIdeExtra === 'object' && 'run' in promptIdeExtra) {
        delete (promptIdeExtra as Record<string, unknown>).run
      }
      clearLinkedClipText(graph)
      configureWorkflowControls(app)
      for (const node of promptNodes(graph)) bind(node)
      await includeExistingNestedImages(host)
      application?.update()
    },
    commands: [{ id: 'PromptIDE.OpenEditor', label: '编辑提示词', function: () => {
      if (!application?.focus()) open()
    } }],
    menuCommands: [{ path: ['Prompt IDE'], commands: ['PromptIDE.OpenEditor'] }],
    keybindings: [{
      combo: { key: 'p', alt: true, ...(navigator.platform.startsWith('Mac') ? { meta: true } : { ctrl: true }) },
      commandId: 'PromptIDE.OpenEditor',
    }],
  })
}
