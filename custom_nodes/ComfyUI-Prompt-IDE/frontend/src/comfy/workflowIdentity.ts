import type { ComfyApp, ComfyGraph, ComfyNode } from './host'

export function rootGraph(app: ComfyApp): ComfyGraph {
  return app.rootGraph ?? app.graph.rootGraph ?? app.graph
}

export function encodeNodeLocator(nodeId: string, subgraphId?: string): string {
  if (nodeId.includes(':')) {
    return subgraphId ? `~subgraph:${subgraphId}:${encodeURIComponent(nodeId)}` : `~root:${encodeURIComponent(nodeId)}`
  }
  return subgraphId ? `${subgraphId}:${nodeId}` : nodeId
}

export function locatorForNode(root: ComfyGraph, node: ComfyNode): string {
  const subgraphId = node.graph && node.graph !== root ? node.graph.id : undefined
  return encodeNodeLocator(String(node.id), subgraphId)
}

export function locateNode(root: ComfyGraph, locator: string): ComfyNode | null {
  const parts = locator.split(':')
  const head = parts[0] ?? ''
  const second = parts[1] ?? ''
  const graph = head === '~subgraph' ? (second ? root.subgraphs?.get(second) : undefined)
    : head === '~root' || parts.length === 1 ? root
    : head ? root.subgraphs?.get(head) : undefined
  const rawId = parts.at(-1) ?? ''
  const id = head === '~root' || head === '~subgraph'
    ? decodeURIComponent(rawId) : rawId
  return graph?.getNodeById(id) ?? null
}

export function promptNodes(root: ComfyGraph): ComfyNode[] {
  return [root, ...(root.subgraphs?.values() ?? [])]
    .flatMap(graph => graph.nodes)
    .filter(node => (node.comfyClass ?? node.type) === 'PromptIDE')
}
