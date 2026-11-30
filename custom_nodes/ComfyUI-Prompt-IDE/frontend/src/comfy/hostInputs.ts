import type { HostInputs, HostInputValue, HostTarget } from '../../../contracts/host'
import type { ComfyApp, ComfyNode, ComfyWidget } from './host'
import { locateNode, rootGraph } from './workflowIdentity'

export class HostInputError extends Error {
  constructor(readonly code: string, message: string, readonly target: HostTarget) {
    super(message)
  }
}

let app: ComfyApp
export function configureHostInputs(hostApp: ComfyApp) { app = hostApp }

function resolve(target: HostTarget): { node: ComfyNode; widget: ComfyWidget; value: HostInputValue } {
  const graph = rootGraph(app)
  if (graph.id !== target.workflowId)
    throw new HostInputError('WORKFLOW_CHANGED', '当前工作流已切换，请重新选择目标。', target)
  const node = locateNode(graph, target.nodeLocatorId)
  const widget = node?.widgets?.find(item => item.name === target.inputName)
  if (!node || node.type !== target.expectedNodeType || !widget)
    throw new HostInputError('HOST_TARGET_MISSING', `找不到 ${target.expectedNodeType} 的 ${target.inputName} 控件。`, target)
  const linked = node.inputs?.some(input =>
    (input.name === target.inputName || input.widget?.name === target.inputName) && input.link != null)
  if (linked)
    throw new HostInputError('HOST_INPUT_LINKED', `${node.title ?? node.type} 的 ${widget.name} 由上游节点提供。`, target)
  const value = widget.value
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
    throw new HostInputError('HOST_INPUT_TYPE', `${widget.name} 当前值不可编辑。`, target)
  return { node, widget, value }
}

function comboValues(widget: ComfyWidget): unknown[] | undefined {
  const values = widget.options?.values
  return typeof values === 'function' ? values.call(widget) : values
}

export function readHostInput(target: HostTarget): HostInputValue {
  return resolve(target).value
}

export function hostInputOptions(target: HostTarget): string[] {
  return (comboValues(resolve(target).widget) ?? []).filter((value): value is string => typeof value === 'string')
}

function isImageReference(value: HostInputValue): boolean {
  if (typeof value !== 'string') return false
  const filename = value.replace(/ \[(?:input|output|temp)\]$/, '')
  return filename.length > 0 && !filename.includes('\0') && !filename.includes(':') &&
    filename.split(/[/\\]/).every(segment => segment && segment !== '..' && segment !== '.')
}

function validated(target: HostTarget, value: HostInputValue) {
  const resolved = resolve(target)
  const { node, widget, value: current } = resolved
  if (typeof value !== typeof current || (typeof value === 'number' && !Number.isFinite(value)))
    throw new HostInputError('HOST_INPUT_TYPE', `${widget.name} 的值类型无效。`, target)
  const options = comboValues(widget)
  const imageWidget = node.type === 'LoadImage' && widget.name === 'image'
  const allowedOption = options?.includes(value) || (imageWidget && isImageReference(value))
  if (value !== current && (options || imageWidget) && !allowedOption)
    throw new HostInputError('HOST_INPUT_OPTION', `${widget.name} 没有此选项。`, target)
  if (typeof value === 'number' && (value < (widget.options?.min ?? -Infinity) || value > (widget.options?.max ?? Infinity)))
    throw new HostInputError('HOST_INPUT_RANGE', `${widget.name} 超出可用范围。`, target)
  return resolved
}

export function validateHostInput(target: HostTarget, value: HostInputValue): void {
  validated(target, value)
}

export function applyHostInput(target: HostTarget, value: HostInputValue): void {
  const { node, widget, value: before } = validated(target, value)
  if (Object.is(before, value)) return
  const graph = rootGraph(app)
  graph.beforeChange?.()
  try {
    widget.value = value
    widget.callback?.(value, app.canvas, node)
    node.setDirtyCanvas?.(true, true)
  } finally {
    graph.afterChange?.()
  }
}

export const hostInputs: HostInputs & { options(target: HostTarget): string[] } = {
  readHostInput, validateHostInput, applyHostInput, options: hostInputOptions,
}
