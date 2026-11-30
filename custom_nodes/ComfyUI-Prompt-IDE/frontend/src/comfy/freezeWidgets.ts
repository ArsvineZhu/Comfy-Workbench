import type { FrozenPromptDocument } from '../../../contracts/document'
import { validateFreeze } from '../document/validate'
import type { WorkflowJson } from './host'

export function parseFrozenJson(value: unknown): FrozenPromptDocument | null {
  return typeof value === 'string' && value.length ? validateFreeze(JSON.parse(value)) : null
}

export function readSerializedFreeze(node: Record<string, unknown>): FrozenPromptDocument | null {
  const positional = Array.isArray(node.widgets_values) ? node.widgets_values : []
  const named = namedValues(node)
  const freeze = parseFrozenJson(positional[2] ?? named.document_json)
  if (!freeze) return null
  if ((positional[0] ?? named.positive) !== freeze.positive || (positional[1] ?? named.negative) !== freeze.negative)
    throw new Error('工作流中的 Prompt IDE 文档与两个提示词控件不一致。请重新打开提示词编辑器。')
  return freeze
}

function namedValues(node: Record<string, unknown>): Record<string, unknown> {
  const values = node.widgets_values
  const named = node.widgets ?? node.widgets_values_named ??
    (values && !Array.isArray(values) ? values : undefined)
  return named && typeof named === 'object' ? named as Record<string, unknown> : {}
}

function bindingLocatorId(nodeId: string, subgraphId?: string): string {
  if (nodeId.includes(':')) {
    return subgraphId ? `~subgraph:${subgraphId}:${encodeURIComponent(nodeId)}` : `~root:${encodeURIComponent(nodeId)}`
  }
  return subgraphId ? `${subgraphId}:${nodeId}` : nodeId
}

export function scrubSerializedPromptNode(node: Record<string, unknown>): void {
  node.widgets_values = ['', '']
  if (node.widgets_values_named && typeof node.widgets_values_named === 'object' && !Array.isArray(node.widgets_values_named)) {
    node.widgets_values_named = { positive: '', negative: '' }
  }
}

/** Serialized subgraph type is its definition UUID. API keys use instance paths. */
export function serializedPromptNodes(
  workflow: WorkflowJson,
): Array<{ executionId: string; nodeLocatorId: string; node: Record<string, unknown> }> {
  const definitions = new Map(workflow.definitions?.subgraphs.map(graph => [graph.id, graph]) ?? [])
  const results: Array<{ executionId: string; nodeLocatorId: string; node: Record<string, unknown> }> = []
  function visit(
    nodes: Array<Record<string, unknown>>,
    path: string[],
    subgraphId: string | undefined,
    ancestors: Set<unknown>,
  ) {
    for (const node of nodes) {
      const id = String(node.id)
      const executionId = [...path, id].join(':')
      if (node.type === 'PromptIDE') {
        results.push({ executionId, nodeLocatorId: bindingLocatorId(id, subgraphId), node })
      }
      const child = definitions.get(node.type)
      if (child && !ancestors.has(child.id) && Array.isArray(child.nodes)) {
        visit(child.nodes, [...path, id], String(child.id), new Set([...ancestors, child.id]))
      }
    }
  }
  visit(workflow.nodes, [], undefined, new Set())
  return results
}
