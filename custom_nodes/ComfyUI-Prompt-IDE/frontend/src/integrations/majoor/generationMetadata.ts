import type { ExternalGeneration, ImageCandidate, PromptPairCandidate } from '../../../../contracts/integrations'
import { readSerializedFreeze, serializedPromptNodes } from '../../comfy/freezeWidgets'
import type { WorkflowJson } from '../../comfy/host'
import { object, text, textList } from '../upstream'

function jsonObject(value: unknown) {
  if (typeof value !== 'string') return object(value)
  try {
    return object(JSON.parse(value))
  } catch {
    return undefined
  }
}

function frozenSnapshot(workflow: Record<string, unknown> | undefined, raw: Record<string, unknown>) {
  const run = jsonObject(raw.prompt_ide) ?? object(object(workflow?.extra)?.prompt_ide)?.run
  const documents = object(run)?.documents
  if (Array.isArray(documents) && documents.length === 1) return object(documents[0])?.freeze
  if (!workflow || !Array.isArray(workflow.nodes)) return undefined
  const found = serializedPromptNodes(workflow as unknown as WorkflowJson)
    .flatMap(({ node }) => readSerializedFreeze(node) ?? [])
  return found.length === 1 ? found[0] : undefined
}

function samplerPrompts(prompt: Record<string, unknown>): PromptPairCandidate[] {
  const readText = (value: unknown, visited = new Set<string>()): string | undefined => {
    if (typeof value === 'string') return value
    if (!Array.isArray(value) || value.length !== 2) return undefined
    const id = String(value[0])
    if (visited.has(id)) return undefined
    visited.add(id)
    const node = object(prompt[id])
    const inputs = object(node?.inputs)
    if (node?.class_type === 'ComfySwitchNode') {
      let enabled = inputs?.switch
      if (Array.isArray(enabled)) {
        const control = object(prompt[String(enabled[0])])
        enabled = control?.class_type === 'PrimitiveBoolean' ? object(control.inputs)?.value : undefined
      }
      return typeof enabled === 'boolean' ? readText(inputs?.[enabled ? 'on_true' : 'on_false'], visited) : undefined
    }
    if (node?.class_type === 'PromptIDE' || node?.class_type === 'ControlNetApplyAdvanced') {
      const side = value[1] === 0 ? 'positive' : value[1] === 1 ? 'negative' : undefined
      return side ? readText(inputs?.[side], visited) : undefined
    }
    return readText(inputs?.text ?? inputs?.conditioning ?? inputs?.string, visited)
  }
  const pairs = Object.entries(prompt).flatMap(([id, value]) => {
    const node = object(value)
    const inputs = object(node?.inputs)
    if (!inputs || !('positive' in inputs) || !('negative' in inputs)
        || node?.class_type === 'ControlNetApplyAdvanced' || node?.class_type === 'PromptIDE') return []
    const positive = readText(inputs.positive)
    const negative = readText(inputs.negative)
    if (positive === undefined || negative === undefined) return []
    return [{
      label: text(object(node?._meta)?.title) ?? `采样节点 ${id}`,
      positive, negative, sourceNodeId: id,
    }]
  })
  if (pairs.length) return pairs
  return Object.entries(prompt).flatMap(([id, value]) => {
    const node = object(value)
    const inputs = object(node?.inputs)
    if (node?.class_type !== 'PromptIDE' || typeof inputs?.positive !== 'string' || typeof inputs.negative !== 'string') return []
    return [{ label: `Prompt IDE · ${id}`, positive: inputs.positive, negative: inputs.negative, sourceNodeId: id }]
  })
}

export function generationTextSources(generation: ExternalGeneration) {
  const info = object(generation.rawMetadata.geninfo)
  return {
    positive: textList(info?.all_positive_prompts),
    negative: textList(info?.all_negative_prompts),
  }
}

export function decodeGeneration(asset: ImageCandidate, detail: Record<string, unknown>): ExternalGeneration {
  const raw = jsonObject(detail.metadata_raw ?? detail.raw) ?? {}
  const metadata = object(raw.metadata) ?? raw
  const info = jsonObject(detail.geninfo) ?? jsonObject(raw.geninfo)
  const workflow = jsonObject(detail.workflow) ?? jsonObject(metadata.workflow)
  const apiPrompt = jsonObject(detail.prompt) ?? jsonObject(metadata.prompt)
  const promptPairs = apiPrompt ? samplerPrompts(apiPrompt) : []
  const positive = object(info?.positive)?.value
  const negative = object(info?.negative)?.value
  if (typeof positive === 'string' || typeof negative === 'string') {
    const pair = {
      label: '主要提示词',
      positive: typeof positive === 'string' ? positive : '',
      negative: typeof negative === 'string' ? negative : '',
    }
    if (!promptPairs.some((item) => item.positive === pair.positive && item.negative === pair.negative)) {
      promptPairs.unshift(pair)
    }
  }
  return {
    provider: 'majoor', asset, workflow, apiPrompt, promptPairs,
    promptIdeSnapshot: frozenSnapshot(workflow, { ...metadata, prompt_ide: detail.prompt_ide ?? metadata.prompt_ide }),
    rawMetadata: { ...raw, geninfo: info },
  }
}
