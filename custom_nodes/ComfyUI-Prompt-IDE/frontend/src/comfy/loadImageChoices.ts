import { pathWithQuery } from '../http'
import type { ComfyHost, ComfyWidget } from './host'
import { rootGraph } from './workflowIdentity'

function nestedInputPath(value: string) {
  const path = value.endsWith(' [input]') ? value.slice(0, -8) : value
  if (path.endsWith(' [output]') || path.endsWith(' [temp]') ||
      path.includes('\\') || path.includes(':') || path.includes('\0')) return
  const parts = path.split('/')
  if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..')) return
  return { filename: parts.at(-1)!, subfolder: parts.slice(0, -1).join('/'), type: 'input' }
}

function choices(widget: ComfyWidget) {
  const options = widget.options
  const values = options?.values
  return typeof values === 'function' ? values.call(options) : values
}

export async function includeExistingNestedImages(host: ComfyHost) {
  const graph = rootGraph(host.app)
  const graphId = graph.id
  const nodes = [graph, ...(graph.subgraphs?.values() ?? [])].flatMap(scope => scope.nodes)
  if (!nodes.some(node => (node.comfyClass ?? node.type) === 'PromptIDE')) return

  await Promise.all(nodes.filter(node => (node.comfyClass ?? node.type) === 'LoadImage').map(async node => {
    const widget = node.widgets?.find(widget => widget.name === 'image')
    const value = widget?.value
    if (!widget || typeof value !== 'string') return
    const path = nestedInputPath(value)
    const originalChoices = choices(widget)
    if (!path || !Array.isArray(originalChoices) || originalChoices.includes(value)) return

    const verified = await host.api.fetchApi(pathWithQuery('/view', path), {
      method: 'HEAD', signal: AbortSignal.timeout(2500),
    }).catch(() => undefined)
    if (!verified?.ok || rootGraph(host.app) !== graph || graph.id !== graphId || widget.value !== value) return

    const options = widget.options
    const provider = options?.values
    const add = (values: unknown[]) => values.includes(value) ? values : [...values, value]
    if (typeof provider === 'function') widget.options = { ...options, values: () => add(provider.call(options)) }
    else if (Array.isArray(provider)) widget.options = { ...options, values: add(provider) }
  }))
}
