export interface ComfyHost {
  app: ComfyApp
  api: ComfyApi
  widgets: ComfyWidgets
}

export interface ComfyApi extends EventTarget {
  fetchApi(path: string, init?: RequestInit): Promise<Response>
  apiURL(path: string): string
  queuePrompt(number: number, data: { output: Record<string, unknown>; workflow: WorkflowJson }, ...options: unknown[]): Promise<{ prompt_id: string }>
}

export interface WorkflowJson {
  id?: string
  nodes: Array<Record<string, unknown>>
  extra?: Record<string, unknown>
  definitions?: { subgraphs: Array<Record<string, unknown>> }
}

export interface ComfyWidget {
  name: string
  label?: string
  value: unknown
  type: string
  options?: { serialize?: boolean; values?: unknown[] | (() => unknown[]); min?: number; max?: number }
  hidden?: boolean
  serialize?: boolean
  element?: HTMLElement
  callback?: (...args: unknown[]) => void
}

export interface ComfyNode {
  id: number | string
  type: string
  comfyClass?: string
  title?: string
  graph?: ComfyGraph
  properties?: Record<string, unknown>
  widgets?: ComfyWidget[]
  inputs?: Array<{ name: string; link?: number | string | null; widget?: { name: string } }>
  pos?: ArrayLike<number>
  size?: ArrayLike<number>
  setPos?(x: number, y: number): void
  onRemoved?: (...args: unknown[]) => void
  onAdded?: (...args: unknown[]) => void
  onSerialize?: (serialized: Record<string, unknown>) => void
  addWidget(type: string, name: string, value: unknown, callback: () => void, options?: Record<string, unknown>): ComfyWidget
  addDOMWidget(name: string, type: string, element: HTMLElement, options?: Record<string, unknown>): ComfyWidget
  setDirtyCanvas?(foreground: boolean, background: boolean): void
}

export interface ComfyGraph {
  id?: string
  rootGraph?: ComfyGraph
  nodes: ComfyNode[]
  _nodes?: ComfyNode[]
  extra?: Record<string, unknown>
  subgraphs?: Map<string, ComfyGraph>
  getNodeById(id: string | number): ComfyNode | null
  add?(node: ComfyNode): void
  beforeChange?(): void
  afterChange?(): void
  change?(): void
}

interface SidebarTab {
  id: string
  title: string
  tooltip?: string
  icon?: string
  type: 'custom'
  render(container: HTMLElement): void
  destroy(): void
}

export interface ComfyApp {
  graph: ComfyGraph
  rootGraph?: ComfyGraph
  canvas?: { selected_nodes?: Record<string, ComfyNode> }
  extensionManager: {
    registerSidebarTab(tab: SidebarTab): void
    workflow?: { activeWorkflow?: { filename?: string; path?: string; activeMode?: string | null } }
  }
  registerExtension(extension: {
    name: string
    setup?: () => void | Promise<void>
    nodeCreated?: (node: ComfyNode) => void
    loadedGraphNode?: (node: ComfyNode) => void
    beforeConfigureGraph?: () => void
    afterConfigureGraph?: () => void | Promise<void>
    commands?: Array<{ id: string; label: string; function: () => unknown }>
    menuCommands?: Array<{ path: string[]; commands: string[] }>
    keybindings?: Array<{ combo: { key: string; ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean }; commandId: string }>
  }): void
  queuePrompt(number: number, batchCount?: number, options?: unknown): Promise<unknown>
  graphToPrompt(): Promise<{output: Record<string, unknown>; workflow: WorkflowJson}>
  loadGraphData(data: unknown): Promise<void>
}

export interface ComfyWidgets {
  STRING(node: ComfyNode, name: string, data: [string, Record<string, unknown>], app: ComfyApp): { widget: ComfyWidget }
}
