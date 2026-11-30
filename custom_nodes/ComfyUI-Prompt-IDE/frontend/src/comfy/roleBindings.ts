import type { HostTarget } from '../../../contracts/host'
import type { DocumentStore } from '../../../contracts/document'
import type { ComfyApp, ComfyWidget } from './host'
import { locateNode, rootGraph } from './workflowIdentity'

type Role = 'reference' | 'lora' | 'checkpoint' | 'weight'
const slots: Record<string, [Role, string]> = {
  scene: ['reference', '场景 / 光影参考'],
  pose: ['reference', '估姿源图'],
  drawnPose: ['reference', '手绘骨骼'],
  reference: ['reference', '配色参考'],
  eraseMask: ['reference', '擦除区域'],
  checkpoint: ['checkpoint', '基础模型'],
  washCheckpoint: ['checkpoint', '洗平模型'],
  characterLora: ['lora', '角色 LoRA'],
  styleLora: ['lora', '风格 LoRA'],
  washLora: ['lora', '洗平 LoRA'],
  characterStrength: ['weight', '角色 LoRA 强度'],
  styleStrength: ['weight', '风格 LoRA 强度'],
  washStrengthModel: ['weight', '洗平模型强度'],
  washStrengthClip: ['weight', '洗平 CLIP 强度'],
}

const labeledModeSources = new WeakSet<ComfyWidget>()
const utilityLabels: Record<string, string> = {
  width: '画布宽度', height: '画布高度', offsetX: '骨骼水平偏移', offsetY: '骨骼垂直偏移',
  controlnetStrength: 'ControlNet 强度', ipadapterStrength: 'IPAdapter 强度', lowerEraseRatio: '底部擦除比例',
}
const controlLabels: Record<string, string> = {
  source: '生成方式', pose_source: '姿态来源', controlnet_enabled: '使用姿态控制',
  ipadapter_enabled: '使用配色参考', mask_erase_enabled: '使用擦除蒙版',
  wash_enabled: '洗平', upscale_enabled: '分块精修', face_enabled: '修脸',
  seed: '随机种子', steps: '采样步数', cfg: '提示词引导（CFG）', sampler_name: '采样器',
  scheduler: '调度器', denoise: '降噪', upscale_by: '放大倍率', batch_size: '批次大小',
  saturation: '场景饱和度', blur_radius: '场景模糊半径', sigma: '场景模糊 Sigma',
  style_enabled: '使用光影风格参考', style_weight: '光影风格参考强度',
  style_weight_type: '光影风格注入模式', style_start_at: '光影风格起始步', style_end_at: '光影风格结束步',
}

function labelControl(widget: ComfyWidget | undefined, label: string | undefined) {
  if (widget && label && (!widget.label || widget.label === widget.name)) widget.label = label
}

export function configureWorkflowControls(app: ComfyApp) {
  const graph = rootGraph(app)
  const roles = (graph.extra?.prompt_ide as { bindings?: Record<string, HostTarget> })?.bindings
  if (!roles) return
  for (const [key, target] of Object.entries(roles)) {
    if (target.workflowId !== graph.id) continue
    const node = locateNode(graph, target.nodeLocatorId)
    if (node?.type === target.expectedNodeType) {
      labelControl(node.widgets?.find(widget => widget.name === target.inputName), slots[key]?.[1] ?? utilityLabels[key])
    }
  }
  for (const node of graph.nodes) {
    if (node.type !== 'PromptIDEWorkflowModes' && !graph.subgraphs?.has(node.type)) continue
    for (const widget of node.widgets ?? []) labelControl(widget, controlLabels[widget.name])
  }
  const controlRoles = ['characterStrength', 'styleStrength', 'controlnetStrength', 'ipadapterStrength', 'lowerEraseRatio']
  for (const key of controlRoles) {
    const target = roles[key]
    if (!target || target.workflowId !== graph.id || target.expectedNodeType !== 'PrimitiveFloat') continue
    const node = locateNode(graph, target.nodeLocatorId)
    if (node?.type !== target.expectedNodeType) continue
    const widget = node.widgets?.find(widget => widget.name === target.inputName)
    if (!widget?.options) continue
    Object.assign(widget.options, { precision: 2, round: .01, step2: .01, step: .1 })
    if (key === 'lowerEraseRatio') Object.assign(widget.options, { min: 0, max: 1 })
  }

  const modes = graph.nodes.find(node => node.type === 'PromptIDEWorkflowModes')
  const source = modes?.widgets?.find(widget => widget.name === 'source')
  const denoise = modes?.widgets?.find(widget => widget.name === 'img2img_denoise')
  if (!source || !denoise) return

  const updateDenoiseLabel = () => {
    denoise.label = source.value === 'empty' ? '图生图降噪（纯生成 1.0）' : '图生图降噪'
    modes?.setDirtyCanvas?.(true, false)
  }
  if (!labeledModeSources.has(source)) {
    const onChange = source.callback
    source.callback = function (...args) {
      onChange?.apply(this, args)
      updateDenoiseLabel()
    }
    labeledModeSources.add(source)
  }
  updateDenoiseLabel()
}

export function roleTargets(app: ComfyApp, store: DocumentStore) {
  const graph = rootGraph(app)
  if (graph.id !== store.session.binding.workflowId) return []
  const bindings = (graph.extra?.prompt_ide as { bindings?: Record<string, HostTarget> })?.bindings
  return Object.entries(bindings ?? {}).flatMap(([key, target]) => {
    const slot = slots[key]
    return slot && target.workflowId === graph.id
      ? [{ key, role: slot[0], label: slot[1], target }] : []
  })
}
