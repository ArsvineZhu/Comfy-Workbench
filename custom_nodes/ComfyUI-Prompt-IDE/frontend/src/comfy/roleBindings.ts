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
}

const slotWeights: Record<string, readonly string[]> = {
  characterLora: ['characterStrength'],
  styleLora: ['styleStrength'],
  washLora: ['washStrengthModel'],
}

const labeledModeSources = new WeakSet<ComfyWidget>()
const utilityLabels: Record<string, string> = {
  width: '画布宽度', height: '画布高度', offsetX: '骨骼水平偏移', offsetY: '骨骼垂直偏移',
  controlnetStrength: 'ControlNet 强度', ipadapterStrength: 'IPAdapter 强度', lowerEraseRatio: '底部擦除比例',
}
const controlLabels: Record<string, string> = {
  source: '生成方式', pose_source: '姿态来源', controlnet_enabled: '启用姿态控制',
  ipadapter_enabled: '启用配色参考', mask_erase_enabled: '启用擦除蒙版',
  wash_enabled: '启用洗平重绘', upscale_enabled: '启用分块精修', face_enabled: '启用人脸修复',
  seed: '随机种子', steps: '采样步数', cfg: '提示词引导（CFG）', sampler_name: '采样器',
  scheduler: '调度器', denoise: '降噪强度', upscale_by: '放大倍率', batch_size: '生成数量',
  saturation: '场景饱和度', blur_radius: '场景模糊半径', sigma: '场景模糊力度（Sigma）',
  weight: '配色参考强度',
  ipadapter_file: 'IPA 模型',
  clip_name: 'CLIP 视觉模型',
  start_at: '配色起始步',
  end_at: '配色结束步',
  weight_type: '配色注入模式',
  combine_embeds: '特征合并方式',
  embeds_scaling: '特征缩放方式',
  style_enabled: '启用光影风格参考', style_weight: '光影风格参考强度',
  style_weight_type: '光影风格注入模式', style_start_at: '光影风格起始步', style_end_at: '光影风格结束步',
  style_ref_mode: '参考图去串色模式',
  accent_suppress: '非肤色强调色抑制',
  dark_chroma_cap: '暗部暖色保底上限',
  post_style_enabled: '精修阶段锁定光影',
  post_style_weight: '精修光影锁定强度',
  post_style_end_at: '精修光影结束步',
  char_strength_clip: '角色 LoRA 文本（CLIP）强度',
  char_in_weight: '角色 LoRA 输入层（IN）权重',
  char_mid_weight: '角色 LoRA 中间层（MID）权重',
  char_out_weight: '角色 LoRA 输出层（OUT）权重',
  style_in_weight: '主风格 LoRA 输入层（IN）权重',
  style_mid_weight: '主风格 LoRA 中间层（MID）权重',
  style_out_weight: '主风格 LoRA 输出层（OUT）权重',
  sampling: '预测模式',
  zsnr: '零终端信噪比（ZSNR）',
  rescale_cfg: 'CFG 缩放（RescaleCFG）',
  scene_active: '启用场景光影参考',
  enabled: '启用肌肤光色对齐',
  strength: '肌肤光色对齐强度',
  shadow_lift: '阴影提亮（消暗沉）',
  shadow_warmth: '阴影暖红（去灰黄）',
  shadow_chroma: '阴影红润通透度',
  sss_edge: '明暗交界散射红边',
  protect_l: '深色线稿保护阈值',
  line_protect: '细线稿锐度保护',
  parser_backend: '皮肤分割引擎',
  reference_match: '参考图肤色分布匹配',
  reference_enabled: '启用参考图肤色匹配',
  tone_preset: '肤色光照预设',
  sun_halation: '高光漫射红光晕',
  shadow_floor: '暗部黑位保护抬升',
  highlight_rolloff: '高光奶油柔化',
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
    if (
      node.type !== 'PromptIDEWorkflowModes' &&
      node.type !== 'PromptIDESkinLightingGrade' &&
      !graph.subgraphs?.has(node.type)
    ) {
      continue
    }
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
    if (!slot || target.workflowId !== graph.id) return []
    const weightTargetKeys = slotWeights[key]
    return [{
      key,
      role: slot[0],
      label: slot[1],
      ...(weightTargetKeys ? { weightTargetKeys } : {}),
      target,
    }]
  })
}
