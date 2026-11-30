import type { HostTarget } from '../../../contracts/host'
import type { ComfyHost, ComfyWidget, WorkflowJson } from './host'

type NodeId = number | string
type Point = [number, number]
type Endpoint = readonly [NodeId, number]
type InputSlot = { name: string; label?: string; type: string; link?: number | null; widget?: { name: string } }
type OutputSlot = { name: string; type: string; links?: number[] | null }
type Link = { origin_id: NodeId; origin_slot: number; target_id: NodeId; target_slot: number }
type Port = { linkIds: number[]; connect(slot: InputSlot | OutputSlot, node: NativeNode): Link | undefined }
type NativeWidget = ComfyWidget & { label?: string; widgetId?: string }

interface NativeNode {
  id: NodeId
  type: string
  title: string
  pos: Point
  size: Point
  inputs: InputSlot[]
  outputs: OutputSlot[]
  widgets?: NativeWidget[]
  subgraph?: NativeSubgraph
  flags: { collapsed?: boolean }
  setPos(x: number, y: number): void
  setSize(size: Point): void
  computeSize(): Point
  disconnectInput(index: number | string): boolean
  connectSlots(output: OutputSlot, target: NativeNode, input: InputSlot): Link | null
}

interface NativeGraph {
  id: string
  name?: string
  extra: Record<string, unknown>
  nodes: NativeNode[]
  groups: object[]
  add(node: NativeNode): void
  remove(node: NativeNode | object): void
  getLink(id: number): Link | undefined
  getNodeById(id: NodeId): NativeNode | null
  convertToSubgraph(items: Set<NativeNode>): { subgraph: NativeSubgraph; node: NativeNode }
}

interface NativeSubgraph extends NativeGraph {
  inputs: Port[]
  outputs: Port[]
  addInput(name: string, type: string): Port
  addOutput(name: string, type: string): Port
  renameInput(port: Port, name: string): void
  renameOutput(port: Port, name: string): void
}

export interface NodeMapping {
  originalId: number
  subgraphId?: string
  localNodeId: string
  executionId: string
}

export interface BuiltWorkflow {
  workflow: WorkflowJson
  nodeMap: NodeMapping[]
}

const originalTypes: Record<number, string> = {
  1: 'PrimitiveInt', 2: 'PrimitiveInt', 3: 'FineFloat', 4: 'FineFloat',
  5: 'FineFloat', 6: 'FineFloat', 7: 'FineFloat', 8: 'LoadImage',
  9: 'ImageScale', 10: 'VAEEncode', 12: 'SaveImage', 13: 'EmptyLatentImage',
  14: 'LoadImage', 15: 'ImageScale', 17: 'AnimePoseEstimator', 18: 'PreviewImage',
  19: 'GetImageSize', 20: 'ComfyMathExpression', 21: 'ComfyMathExpression',
  22: 'EmptyImage', 23: 'ImageCompositeMasked', 24: 'PreviewImage', 25: 'LoadImage',
  26: 'CheckpointLoaderSimple', 27: 'LoraLoader', 28: 'LoraLoader', 29: 'CLIPTextEncode',
  30: 'CLIPTextEncode', 31: 'ControlNetLoader', 32: 'ControlNetApplyAdvanced',
  33: 'IPAdapterModelLoader', 34: 'CLIPVisionLoader', 35: 'LoadImage', 36: 'IPAdapterAdvanced',
  37: 'KSampler', 38: 'VAEDecode', 41: 'UpscaleModelLoader', 42: 'UltimateSDUpscale',
  47: 'PreviewImage', 48: 'CheckpointLoaderSimple', 49: 'LoraLoader', 50: 'VAEEncode',
  51: 'KSampler', 52: 'VAEDecode', 53: 'UltralyticsDetectorProvider', 54: 'FaceDetailer',
  57: 'Note', 58: 'Note', 59: 'Note', 75: 'SaveImage', 77: 'SaveImage',
  79: 'ComfyMathExpression', 80: 'ComfyMathExpression', 81: 'ComfyMathExpression',
  82: 'ComfyMathExpression', 83: 'ComfyMathExpression', 84: 'ComfyMathExpression',
  85: 'ComfyMathExpression', 86: 'EmptyImage', 87: 'FineShiftImage', 88: 'PreviewImage',
  90: 'PrimitiveInt', 91: 'PrimitiveInt', 92: 'LoadImage', 93: 'MaskToImage',
  94: 'ImageScale', 95: 'ImageToMask', 96: 'ImageCompositeMasked',
}

const removed = [12, 18, 57, 58, 59]
const roleOwners = {
  scene: [8, 'image'], pose: [14, 'image'], drawnPose: [25, 'image'], reference: [35, 'image'],
  eraseMask: [92, 'image'], width: [1, 'value'], height: [2, 'value'], characterStrength: [3, 'value'],
  styleStrength: [4, 'value'], controlnetStrength: [5, 'value'], ipadapterStrength: [6, 'value'],
  lowerEraseRatio: [7, 'value'], offsetX: [90, 'value'], offsetY: [91, 'value'],
} as const

const switchDefinitions = [
  ['scene.latent', 0, [13, 0], [10, 0]],
  ['pose.source', 1, [25, 0], [17, 0]],
  ['pose.lower_erase', 4, [87, 0], [23, 0]],
  ['pose.mask_erase', 5, ['pose.lower_erase', 0], [96, 0]],
  ['pose.preview', 2, [86, 0], ['pose.mask_erase', 0]],
  ['reference.model', 3, [28, 0], [36, 0]],
  ['conditioning.positive', 2, [29, 0], [32, 0]],
  ['conditioning.negative', 2, [30, 0], [32, 1]],
  ['wash.image', 6, [38, 0], [52, 0]],
  ['upscale.image', 7, ['wash.image', 0], [42, 0]],
  ['face.image', 8, ['upscale.image', 0], [54, 0]],
] as const

type SwitchRole = typeof switchDefinitions[number][0]
type Member = number | SwitchRole
type Promotion = readonly [id: number, field: string, name?: string, label?: string, role?: string]
type NamedInput = readonly [name: string, target: Member, port: string]
type NamedOutput = readonly [name: string, origin: Member, port: number]
type LateInput = readonly [name: string, type: string, target: number, field: string, source: number | 'modes', output: number]

interface Section {
  title: string
  members: Member[]
  inputs: NamedInput[]
  outputs: NamedOutput[]
  lateInputs?: LateInput[]
  extraOutput?: readonly [name: string, nodeId: number, type: string]
  common: Promotion[]
  advanced: Promotion[]
}

function fields(id: number, ...names: string[]): Promotion[] {
  return names.map(name => [id, name])
}

const sections: Section[] = [
  {
    title: '场景准备', members: [9, 10, 13, 'scene.latent'],
    inputs: [['scene_image', 9, 'image'], ['width', 9, 'width'], ['height', 9, 'height'], ['vae', 10, 'vae'], ['use_scene', 'scene.latent', 'switch']],
    outputs: [['latent', 'scene.latent', 0]], extraOutput: ['fitted_scene', 9, 'IMAGE'],
    common: [], advanced: fields(13, 'batch_size'),
  },
  {
    title: '骨骼准备',
    members: [15, 17, 19, 20, 21, 22, 23, 79, 80, 81, 82, 83, 84, 85, 86, 87, 93, 94, 95, 96, 'pose.source', 'pose.lower_erase', 'pose.mask_erase', 'pose.preview'],
    inputs: [
      ['pose_image', 17, 'image'], ['drawn_pose', 'pose.source', 'on_false'], ['erase_mask', 93, 'mask'],
      ['width', 79, 'values.a'], ['height', 80, 'values.a'], ['lower_erase_ratio', 20, 'values.b'],
      ['use_estimated_pose', 'pose.source', 'switch'],
      ['use_lower_erase', 'pose.lower_erase', 'switch'], ['use_mask_erase', 'pose.mask_erase', 'switch'],
      ['use_controlnet', 'pose.preview', 'switch'],
    ],
    lateInputs: [['offset_x', 'INT', 84, 'values.c', 90, 0], ['offset_y', 'INT', 85, 'values.c', 91, 0]],
    outputs: [['skeleton', 'pose.preview', 0]],
    common: fields(17, 'confidence'), advanced: fields(17, 'mask_gate', 'mask_tolerance', 'border_margin', 'bbox_trim'),
  },
  {
    title: '基础模型', members: [26, 27, 28],
    inputs: [['character_strength', 27, 'strength_model'], ['style_strength', 28, 'strength_model']],
    outputs: [['model', 28, 0], ['clip', 28, 1], ['vae', 26, 2]],
    common: [[26, 'ckpt_name', 'checkpoint', '底模', 'checkpoint'], [27, 'lora_name', 'character_lora', '角色 LoRA', 'characterLora'], [28, 'lora_name', 'style_lora', '主风格 LoRA', 'styleLora']],
    advanced: [],
  },
  {
    title: '配色参考', members: [33, 34, 36, 'reference.model'],
    inputs: [['model', 36, 'model'], ['reference_image', 36, 'image'], ['weight', 36, 'weight'], ['use_ipadapter', 'reference.model', 'switch']],
    outputs: [['model', 'reference.model', 0]],
    common: [], advanced: [...fields(33, 'ipadapter_file'), ...fields(34, 'clip_name'), ...fields(36, 'start_at', 'end_at', 'weight_type', 'combine_embeds', 'embeds_scaling')],
  },
  {
    title: '提示与姿态条件', members: [29, 30, 31, 32, 'conditioning.positive', 'conditioning.negative'],
    inputs: [['positive_text', 29, 'text'], ['negative_text', 30, 'text'], ['clip', 29, 'clip'], ['skeleton', 32, 'image'], ['strength', 32, 'strength'], ['use_controlnet', 'conditioning.positive', 'switch']],
    outputs: [['positive', 'conditioning.positive', 0], ['negative', 'conditioning.negative', 0]],
    common: fields(31, 'control_net_name'), advanced: fields(32, 'start_percent', 'end_percent'),
  },
  {
    title: '主生成', members: [37, 38],
    inputs: [['model', 37, 'model'], ['positive', 37, 'positive'], ['negative', 37, 'negative'], ['latent', 37, 'latent_image'], ['vae', 38, 'vae']],
    lateInputs: [['denoise', 'FLOAT', 37, 'denoise', 'modes', 9]],
    outputs: [['image', 38, 0]],
    common: fields(37, 'seed', 'steps', 'cfg'), advanced: fields(37, 'sampler_name', 'scheduler'),
  },
  {
    title: '洗平', members: [48, 49, 50, 51, 52, 'wash.image'],
    inputs: [['image', 50, 'pixels'], ['positive', 51, 'positive'], ['negative', 51, 'negative'], ['enabled', 'wash.image', 'switch']],
    outputs: [['image', 'wash.image', 0]],
    common: [[51, 'denoise'], [49, 'strength_model', undefined, '风格 LoRA 模型强度', 'washStrengthModel']],
    advanced: [[48, 'ckpt_name', undefined, '洗平底模', 'washCheckpoint'], [49, 'lora_name', undefined, '洗平风格 LoRA', 'washLora'], [49, 'strength_clip', undefined, '风格 LoRA CLIP 强度', 'washStrengthClip'], ...fields(51, 'seed', 'steps', 'cfg', 'sampler_name', 'scheduler')],
  },
  {
    title: '分块精修', members: [41, 42, 'upscale.image'],
    inputs: [['image', 42, 'image'], ['model', 42, 'model'], ['vae', 42, 'vae'], ['positive', 42, 'positive'], ['negative', 42, 'negative'], ['enabled', 'upscale.image', 'switch']],
    outputs: [['image', 'upscale.image', 0]],
    common: fields(42, 'upscale_by', 'denoise', 'tile_width', 'tile_height'),
    advanced: [...fields(41, 'model_name'), ...fields(42, 'seed', 'steps', 'cfg', 'sampler_name', 'scheduler', 'mode_type', 'mask_blur', 'tile_padding', 'seam_fix_mode', 'seam_fix_denoise', 'seam_fix_width', 'seam_fix_mask_blur', 'seam_fix_padding', 'force_uniform_tiles', 'tiled_decode', 'batch_size')],
  },
  {
    title: '修脸', members: [53, 54, 'face.image'],
    inputs: [['image', 54, 'image'], ['model', 54, 'model'], ['clip', 54, 'clip'], ['vae', 54, 'vae'], ['positive', 54, 'positive'], ['negative', 54, 'negative'], ['enabled', 'face.image', 'switch']],
    outputs: [['image', 'face.image', 0]],
    common: fields(54, 'denoise', 'bbox_threshold', 'guide_size', 'max_size'),
    advanced: [...fields(53, 'model_name'), ...fields(54, 'seed', 'steps', 'cfg', 'sampler_name', 'scheduler', 'guide_size_for', 'feather', 'noise_mask', 'force_inpaint', 'bbox_dilation', 'bbox_crop_factor', 'drop_size', 'cycle', 'noise_mask_feather', 'tiled_encode', 'tiled_decode')],
  },
]

function node(graph: NativeGraph, id: NodeId): NativeNode {
  const value = graph.getNodeById(id)
  if (!value) throw new Error(`Node ${id} is missing`)
  return value
}

function widget(owner: NativeNode, name: string): NativeWidget {
  const value = owner.widgets?.find(item => item.name === name)
  if (!value) throw new Error(`${owner.type} #${owner.id}: widget "${name}" is missing`)
  return value
}

function input(target: NativeNode, name: string): InputSlot {
  const slot = target.inputs.find(item => item.name === name)
  if (!slot) throw new Error(`${target.type} #${target.id}: input "${name}" is missing`)
  return slot
}

function connect(graph: NativeGraph, [sourceId, outputIndex]: Endpoint, targetId: NodeId, inputName: string): void {
  const source = node(graph, sourceId)
  const target = node(graph, targetId)
  const output = source.outputs[outputIndex]
  if (!output || !source.connectSlots(output, target, input(target, inputName))) {
    throw new Error(`Cannot connect ${source.type} #${sourceId}:${outputIndex} to ${target.type} #${targetId}.${inputName}`)
  }
}

function make(type: string, title: string): NativeNode {
  const { LiteGraph } = window as unknown as { LiteGraph: { createNode(type: string, title: string): NativeNode | null } }
  const result = LiteGraph.createNode(type, title)
  if (!result) throw new Error(`ComfyUI node type ${type} is unavailable`)
  return result
}

function replace(graph: NativeGraph, id: number, type: string): NativeNode {
  const old = node(graph, id)
  const next = make(type, old.title)
  const incoming = old.inputs.flatMap(slot => {
    const link = slot.link == null ? undefined : graph.getLink(slot.link)
    return link ? [{ name: slot.name, source: [link.origin_id, link.origin_slot] as Endpoint }] : []
  })
  const outgoing = old.outputs.flatMap((slot, outputIndex) => (slot.links ?? []).map(linkId => {
    const link = graph.getLink(linkId)
    if (!link) throw new Error(`Link ${linkId} out of #${id} is missing`)
    const targetInput = node(graph, link.target_id).inputs[link.target_slot]
    if (!targetInput) throw new Error(`Target input ${link.target_slot} on #${link.target_id} is missing`)
    return { outputIndex, target: link.target_id, name: targetInput.name }
  }))
  for (const control of next.widgets ?? []) {
    const previous = old.widgets?.find(item => item.name === control.name)
    if (previous) control.value = previous.value
  }
  next.setPos(...old.pos)
  graph.remove(old)
  next.id = id
  graph.add(next)
  for (const edge of incoming) connect(graph, edge.source, id, edge.name)
  for (const edge of outgoing) connect(graph, [id, edge.outputIndex], edge.target, edge.name)
  return next
}

function add(graph: NativeGraph, type: string, title: string): NativeNode {
  const result = make(type, title)
  graph.add(result)
  return result
}

export function layoutProductionWorkflow(host: ComfyHost): void {
  const graph = (host.app.rootGraph ?? host.app.graph) as unknown as NativeGraph
  const sectionNode = (title: string) => {
    const result = graph.nodes.find(item => item.title === title)
    if (!result) throw new Error(`Production section ${title} is missing`)
    return result
  }
  const byType = (type: string) => {
    const result = graph.nodes.find(item => item.type === type)
    if (!result) throw new Error(`Production node ${type} is missing`)
    return result
  }
  const place = (item: NativeNode, x: number, y: number, size?: Point) => {
    item.setPos(x, y)
    if (size) item.setSize(size)
    return item.size[1]
  }
  const checkpoints = [
    [24, '最终骨骼'], [75, '成型'], [88, '洗平预览'], [47, '分块精修预览'], [77, '最终成品'],
  ] as const
  for (const [id, title] of checkpoints) {
    const item = node(graph, id)
    item.title = title
    item.flags.collapsed = id === 47 || id === 88
  }

  const prompt = byType('PromptIDE')
  let left = 30 + place(prompt, 30, 30, [350, prompt.size[1]]) + 55
  const materials = [[8, '场景图'], [14, '姿态参考图'], [25, '手画骨骼'], [35, '配色参考图'], [92, '骨骼擦除蒙版']] as const
  for (const [id, title] of materials) {
    const item = node(graph, id)
    item.title = title
    left += place(item, 30, left, [350, 285]) + 55
  }
  const shared = [
    [1, '画布宽度', 2, '画布高度'], [3, '角色 LoRA 强度', 4, '主风格 LoRA 强度'],
    [5, 'ControlNet 强度', 6, '配色参考强度'], [7, '去腿比例'], [90, '骨骼偏移 X', 91, '骨骼偏移 Y'],
  ] as const
  const titleControl = (item: NativeNode, title: string) => {
    item.title = title
    input(item, 'value').label = title
    widget(item, 'value').label = title
  }
  for (const [first, firstTitle, second, secondTitle] of shared) {
    const a = node(graph, first)
    titleControl(a, firstTitle)
    let height = place(a, 30, left, [210, a.size[1]])
    if (second !== undefined) {
      const b = node(graph, second)
      titleControl(b, secondTitle)
      height = Math.max(height, place(b, 255, left, [210, b.size[1]]))
    }
    left += height + 55
  }
  place(byType('PromptIDEWorkflowModes'), 30, left)

  let middle = 30
  for (const { title } of sections.slice(0, 5)) {
    const item = sectionNode(title)
    const [width, height] = item.computeSize()
    middle += place(item, 490, middle, [Math.max(310, width), height]) + 60
    if (title === '骨骼准备') middle += place(node(graph, 24), 490, middle, [310, 300]) + 60
  }
  let right = 30
  for (const [index, { title }] of sections.slice(5).entries()) {
    const item = sectionNode(title)
    const [width, height] = item.computeSize()
    const checkpoint = checkpoints[index + 1]
    if (!checkpoint) throw new Error(`Missing checkpoint layout entry for section ${title}`)
    const preview = node(graph, checkpoint[0])
    const stageHeight = place(item, 880, right, [Math.max(310, width), height])
    const previewHeight = place(preview, 1260, right, [330, 340])
    right += Math.max(stageHeight, preview.flags.collapsed ? 48 : previewHeight) + 60
  }
}

export function restoreProductionSeedControls(host: ComfyHost): void {
  const graph = (host.app.rootGraph ?? host.app.graph) as unknown as NativeGraph
  for (const id of [37, 51]) {
    const subgraph = graph.nodes.find(owner => owner.subgraph?.getNodeById(id))?.subgraph
    if (!subgraph) throw new Error(`Production sampler #${id} is missing`)
    const control = widget(node(subgraph, id), 'control_after_generate')
    control.value = 'randomize'
  }
}

export function prepareFlatWorkflow(host: ComfyHost): Map<SwitchRole | 'prompt' | 'modes', NodeId> {
  const graph = (host.app.rootGraph ?? host.app.graph) as unknown as NativeGraph
  for (const [id, expected] of Object.entries(originalTypes)) {
    const loaded = node(graph, Number(id))
    if (loaded.type !== expected) throw new Error(`The v4 workflow needs ${expected} at #${id}, found ${loaded.type}`)
  }
  const originalText = [widget(node(graph, 29), 'text').value, widget(node(graph, 30), 'text').value]
  const originalDenoise = widget(node(graph, 37), 'denoise').value
  for (const id of [3, 4, 5, 6, 7]) replace(graph, id, 'PrimitiveFloat')
  replace(graph, 87, 'PromptIDEImagePlacement')
  for (const id of removed) graph.remove(node(graph, id))
  for (const group of [...graph.groups]) graph.remove(group)

  const prompt = make('PromptIDE', '提示词')
  widget(prompt, 'positive').value = originalText[0]
  widget(prompt, 'negative').value = originalText[1]
  graph.add(prompt)
  const modes = add(graph, 'PromptIDEWorkflowModes', '生成模式')
  widget(modes, 'img2img_denoise').value = originalDenoise
  widget(node(graph, 54), 'force_inpaint').value = false
  widget(node(graph, 84), 'expression').value = 'int((a-b)/2+c)'
  widget(node(graph, 85), 'expression').value = 'int((a-b)/2+c)'
  widget(node(graph, 1), 'control_after_generate').value = 'fixed'
  widget(node(graph, 2), 'control_after_generate').value = 'fixed'

  connect(graph, [prompt.id, 0], 29, 'text')
  connect(graph, [prompt.id, 1], 30, 'text')
  widget(node(graph, 29), 'text').value = ''
  widget(node(graph, 30), 'text').value = ''
  connect(graph, [5, 0], modes.id, 'controlnet_strength')
  connect(graph, [6, 0], modes.id, 'ipadapter_strength')
  connect(graph, [7, 0], modes.id, 'lower_erase_ratio')
  connect(graph, [modes.id, 9], 37, 'denoise')

  const ids = new Map<SwitchRole | 'prompt' | 'modes', NodeId>([['prompt', prompt.id], ['modes', modes.id]])
  const resolve = (member: Member) => typeof member === 'number' ? member : ids.get(member)!
  for (const [role, mode, [no, noSlot], [yes, yesSlot]] of switchDefinitions) {
    const selected = add(graph, 'ComfySwitchNode', role)
    ids.set(role, selected.id)
    connect(graph, [modes.id, mode], selected.id, 'switch')
    connect(graph, [resolve(no), noSlot], selected.id, 'on_false')
    connect(graph, [resolve(yes), yesSlot], selected.id, 'on_true')
  }

  function route(role: SwitchRole, targets: ReadonlyArray<readonly [NodeId, string]>): void {
    for (const [id, port] of targets) connect(graph, [resolve(role), 0], id, port)
  }
  route('scene.latent', [[37, 'latent_image']])
  route('pose.source', [[19, 'image'], [15, 'image']])
  route('pose.lower_erase', [[96, 'destination']])
  route('pose.preview', [[24, 'images'], [32, 'image']])
  route('reference.model', [[37, 'model'], [42, 'model'], [54, 'model']])
  route('conditioning.positive', [37, 51, 42, 54].map(id => [id, 'positive']))
  route('conditioning.negative', [37, 51, 42, 54].map(id => [id, 'negative']))
  route('wash.image', [[42, 'image'], [88, 'images']])
  route('upscale.image', [[54, 'image'], [47, 'images']])
  route('face.image', [[77, 'images']])
  return ids
}

export async function buildProductionWorkflow(
  host: ComfyHost,
  afterPrepare?: () => Promise<void>,
): Promise<BuiltWorkflow> {
  const graph = (host.app.rootGraph ?? host.app.graph) as unknown as NativeGraph
  const ids = prepareFlatWorkflow(host)
  await afterPrepare?.()
  const resolve = (member: Member) => typeof member === 'number' ? member : ids.get(member)!
  const bindings: Record<string, HostTarget> = {}
  const bind = (role: string, owner: NativeNode, name: string) => {
    widget(owner, name)
    bindings[role] = { workflowId: graph.id, nodeLocatorId: String(owner.id), expectedNodeType: owner.type, inputName: name }
  }
  for (const [role, [id, name]] of Object.entries(roleOwners)) bind(role, node(graph, id), name)

  const nodeMap: NodeMapping[] = []
  for (const section of sections) {
    const before = new Map(section.members.map(member => [member, node(graph, resolve(member)).type]))
    // These sockets change position when native cloning materializes widgets.
    // Connect them by name after those inner slots exist.
    for (const [, , id, field] of section.lateInputs ?? []) {
      const target = node(graph, id)
      target.disconnectInput(field)
    }
    const { subgraph, node: outer } = graph.convertToSubgraph(new Set(section.members.map(member => node(graph, resolve(member)))))
    subgraph.name = outer.title = section.title
    for (const member of section.members) {
      const local = node(subgraph, resolve(member))
      if (local.type !== before.get(member)) throw new Error(`${section.title}: incorrect node ${member} in subgraph`)
      if (typeof member === 'number') nodeMap.push({
        originalId: member, subgraphId: subgraph.id, localNodeId: String(local.id), executionId: `${outer.id}:${local.id}`,
      })
    }

    for (const [name, member, field] of section.inputs) {
      const internal = node(subgraph, resolve(member))
      const slot = internal.inputs.indexOf(input(internal, field))
      const port = subgraph.inputs.find(item => item.linkIds.some(id => {
        const link = subgraph.getLink(id)
        return link?.target_id === internal.id && link.target_slot === slot
      }))
      if (!port) throw new Error(`${section.title}: external input ${name} is missing`)
      subgraph.renameInput(port, name)
    }
    for (const [name, type, targetId, field, source, output] of section.lateInputs ?? []) {
      const target = node(subgraph, targetId)
      const newPort = subgraph.addInput(name, type)
      if (!newPort.connect(input(target, field), target)) {
        throw new Error(`${section.title}: cannot connect ${name} to ${targetId}.${field}`)
      }
      connect(graph, [source === 'modes' ? ids.get('modes')! : source, output], outer.id, name)
    }
    for (const [name, member, index] of section.outputs) {
      const source = node(subgraph, resolve(member))
      const port = subgraph.outputs.find(item => item.linkIds.some(id => {
        const link = subgraph.getLink(id)
        return link?.origin_id === source.id && link.origin_slot === index
      }))
      if (!port) throw new Error(`${section.title}: external output ${name} is missing`)
      subgraph.renameOutput(port, name)
    }
    if (section.extraOutput) {
      const [name, id, type] = section.extraOutput
      const source = node(subgraph, id)
      const sourceOutput = source.outputs[0]
      if (!sourceOutput || !subgraph.addOutput(name, type).connect(sourceOutput, source)) {
        throw new Error(`${section.title}: cannot expose output ${name}`)
      }
    }

    for (const promotion of [...section.common, ...section.advanced]) {
      const [id, field, name = field, label, role] = promotion
      const owner = node(subgraph, id)
      const slot = input(owner, field)
      if (!slot.widget) throw new Error(`${section.title}: ${id}.${field} has no widget`)
      const value = widget(owner, slot.widget.name).value
      // Native conversion already promotes reproducibility widgets such as seed.
      let promoted = slot.link == null ? undefined : subgraph.inputs.find(port => port.linkIds.includes(slot.link!))
      if (promoted) {
        const hostSlot = outer.inputs[subgraph.inputs.indexOf(promoted)]
        if (!hostSlot || hostSlot.link != null || hostSlot.widget?.name !== name) throw new Error(`${section.title}: ${id}.${field} is externally driven`)
      } else {
        if (slot.link != null) throw new Error(`${section.title}: ${id}.${field} is internally driven`)
        promoted = subgraph.addInput(name, slot.type)
        if (!promoted.connect(slot, owner)) throw new Error(`${section.title}: cannot promote ${id}.${field}`)
      }
      if (label) subgraph.renameInput(promoted, label)
      widget(outer, name).value = value
      if (role) bind(role, outer, name)
    }
  }

  for (const id of Object.keys(originalTypes).map(Number)) {
    if (removed.includes(id) || nodeMap.some(entry => entry.originalId === id)) continue
    const outer = node(graph, id)
    nodeMap.push({ originalId: id, localNodeId: String(outer.id), executionId: String(outer.id) })
  }
  layoutProductionWorkflow(host)
  restoreProductionSeedControls(host)

  const previous = graph.extra.prompt_ide as Record<string, unknown> | undefined
  graph.extra.prompt_ide = { ...previous, bindings }
  graph.extra.linearMode = true
  const { workflow } = await host.app.graphToPrompt()
  return { workflow, nodeMap: nodeMap.sort((a, b) => a.originalId - b.originalId) }
}

export function productionWorkflowCommand(host: ComfyHost, captureFlat?: () => Promise<void>) {
  return {
    id: 'PromptIDE.BuildProductionWorkflow',
    label: '构建生产工作流',
    function: () => buildProductionWorkflow(host, captureFlat),
  }
}
