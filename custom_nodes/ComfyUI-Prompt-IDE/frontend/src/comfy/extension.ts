import type { ComfyHost, ComfyNode } from './host'
import { mountSidebar, openEditorForActiveBinding } from './panel'
import { configureEditorHost } from '../document/registry'
import { flushDraft } from '../document/drafts'
import { configureIntegrations } from '../integrations/useIntegrations'
import { bindPromptNode, configureNodeBinding, editorBinding, installPromptWidgets } from './nodeBinding'
import { configureHostInputs, hostInputs } from './hostInputs'
import { configureWorkflowControls, roleTargets } from './roleBindings'
import { promptNodes, rootGraph } from './workflowIdentity'
import { installQueueAdapter } from './queue'
import { connectRunEvents } from './history'
import { installApplicationEditor } from './appMode'
import { includeExistingNestedImages } from './loadImageChoices'
import { followHostTheme } from '../ui/theme'

export function registerPromptIDE(host: ComfyHost) {
  const { app, api } = host
  const open = (node?: ComfyNode) => openEditorForActiveBinding(host, node)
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
      configureWorkflowControls(app)
      for (const node of promptNodes(rootGraph(app))) bind(node)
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
