import type { FrozenPromptDocument } from '../../../contracts/document'
import { flushWorkflowBindings, frozenForBinding, waitForWorkflowHydration } from '../document/registry'
import type { ComfyApi, ComfyHost, WorkflowJson } from './host'
import type { ApiWorkflow, PreparedRun, PromptNodeSnapshot, SubmissionEvent } from './runTypes'
import { readSerializedFreeze, scrubSerializedPromptNode, serializedPromptNodes } from './freezeWidgets'
import { prepareRun, recordSubmission } from './history'

interface QueueData { workflow: WorkflowJson; output: ApiWorkflow }
interface CaptureOptions { partialExecutionTargets?: string[] }
export type FreezeResolver = (
  executionId: string,
  nodeLocatorId: string,
  node: Record<string, unknown>,
) => FrozenPromptDocument | null

export function captureSubmission(
  source: QueueData,
  options: CaptureOptions,
  ids: { submissionId: string; createdAt: string },
  resolveFreeze?: FreezeResolver,
): { data: QueueData; run: PreparedRun } {
  const data = structuredClone(source)
  const documents: PromptNodeSnapshot[] = []
  for (const { executionId, nodeLocatorId, node } of serializedPromptNodes(data.workflow)) {
    const apiNode = data.output[executionId]
    const freeze = resolveFreeze?.(executionId, nodeLocatorId, node) ?? readSerializedFreeze(node)
    scrubSerializedPromptNode(node)
    if (apiNode?.class_type !== 'PromptIDE') continue
    if (!freeze) continue
    apiNode.inputs.positive = freeze.positive
    apiNode.inputs.negative = freeze.negative
    documents.push({ nodeExecutionId: executionId, freeze })
  }
  const extra = data.workflow.extra ??= {}
  const priorPromptIde = (extra.prompt_ide && typeof extra.prompt_ide === 'object' ? extra.prompt_ide : {}) as Record<string, unknown>
  extra.prompt_ide = { ...priorPromptIde, run: { submissionId: ids.submissionId, createdAt: ids.createdAt } }
  return { data, run: {
    createdAt: ids.createdAt,
    workflowId: String(data.workflow.id ?? ''),
    documents,
    workflow: data.workflow,
    submittedPrompt: data.output,
    ...(options.partialExecutionTargets ? { partialExecutionTargets: [...options.partialExecutionTargets] } : {}),
  } }
}

const adapter = Symbol.for('ComfyUI-Prompt-IDE.queue')

export function installQueueAdapter({ api }: ComfyHost): () => void {
  const owner = api as ComfyApi & { [adapter]?: () => void }
  if (owner[adapter]) return owner[adapter]
  const original = api.queuePrompt
  const wrapper: ComfyApi['queuePrompt'] = async function(this: ComfyApi, ...args) {
    const [, source, options] = args
    const output = source.output as ApiWorkflow
    if (!Object.values(output).some(node =>
      node.class_type === 'PromptIDE' || node.class_type === 'PromptIDEWorkflowModes'))
      return Reflect.apply(original, this, args)
    if (typeof document !== 'undefined' && document.querySelector('[data-prompt-ide-composing]'))
      throw new Error('请先完成当前文字输入。')
    const workflowId = String(source.workflow.id ?? '')
    await waitForWorkflowHydration(workflowId)
    void flushWorkflowBindings(workflowId)
    const submissionId = crypto.randomUUID()
    const { data, run } = captureSubmission(
      { workflow: source.workflow, output },
      options as CaptureOptions ?? {},
      { submissionId, createdAt: new Date().toISOString() },
      (_executionId, nodeLocatorId, node) =>
        (workflowId ? frozenForBinding({ workflowId, nodeLocatorId }) : null) ?? readSerializedFreeze(node),
    )
    const prepared = await prepareRun(submissionId, run)
    if (!prepared.ok) throw new Error(prepared.error.message)
    args[1] = data
    let accepted: Awaited<ReturnType<ComfyApi['queuePrompt']>>
    try {
      accepted = await Reflect.apply(original, this, args)
    } catch (error) {
      const status = (error as {status?: number})?.status
      const rejected = status !== undefined && status >= 400 && status < 500 && status !== 408
      const event: SubmissionEvent = {
        kind: rejected ? 'rejected' : 'unknown',
        error: {
          phase: 'submit',
          code: rejected ? 'PROMPT_REJECTED' : 'SUBMISSION_UNKNOWN',
          message: String(error),
        },
      }
      void recordSubmission(submissionId, event)
      throw error
    }
    // The durable prepared record and PNG metadata also let the server find the run without this receipt.
    void recordSubmission(submissionId, { kind: 'accepted', promptId: accepted.prompt_id })
    return accepted
  }
  function uninstall() {
    if (api.queuePrompt === wrapper) api.queuePrompt = original
    delete owner[adapter]
  }
  api.queuePrompt = wrapper
  owner[adapter] = uninstall
  return uninstall
}
