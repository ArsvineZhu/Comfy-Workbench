import type { ComfyApi, ComfyHost, WorkflowJson } from './host'
import type { ApiWorkflow, PreparedRun, PromptNodeSnapshot, SubmissionEvent } from './runTypes'
import { readSerializedFreeze, serializedPromptNodes } from './freezeWidgets'
import { prepareRun, recordSubmission } from './history'

interface QueueData { workflow: WorkflowJson; output: ApiWorkflow }
interface CaptureOptions { partialExecutionTargets?: string[] }

export function captureSubmission(
  source: QueueData,
  options: CaptureOptions,
  ids: { submissionId: string; createdAt: string },
): { data: QueueData; run: PreparedRun } {
  const data = structuredClone(source)
  const documents: PromptNodeSnapshot[] = []
  for (const { executionId, node } of serializedPromptNodes(data.workflow)) {
    const apiNode = data.output[executionId]
    if (apiNode?.class_type !== 'PromptIDE') continue
    const freeze = readSerializedFreeze(node)
    if (!freeze) continue
    apiNode.inputs.positive = freeze.positive
    apiNode.inputs.negative = freeze.negative
    documents.push({ nodeExecutionId: executionId, freeze })
  }
  const extra = data.workflow.extra ??= {}
  extra.prompt_ide = { ...extra.prompt_ide as object, run: { ...ids, documents } }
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
    const submissionId = crypto.randomUUID()
    const { data, run } = captureSubmission({ workflow: source.workflow, output }, options as CaptureOptions ?? {},
      { submissionId, createdAt: new Date().toISOString() })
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
