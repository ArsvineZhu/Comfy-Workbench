import type { FrozenPromptDocument } from '../../../contracts/document'
import type { WorkflowJson } from './host'

export interface ApiNode {
  class_type: string
  inputs: Record<string, unknown>
  _meta?: Record<string, unknown>
}
export type ApiWorkflow = Record<string, ApiNode>
export type RunState = 'prepared' | 'submission_unknown' | 'queued' | 'running' |
  'succeeded' | 'failed' | 'interrupted' | 'removed'

export interface PromptNodeSnapshot {
  nodeExecutionId: string
  freeze: FrozenPromptDocument
}

export interface RunOutput {
  nodeExecutionId: string
  filename: string
  subfolder: string
  type: 'input' | 'output' | 'temp'
  cached: boolean
}

export interface GenerationRun {
  submissionId: string
  revision: string
  createdAt: string
  updatedAt: string
  workflowId: string
  state: RunState
  documents: PromptNodeSnapshot[]
  workflow: WorkflowJson
  submittedPrompt: ApiWorkflow
  normalizedPrompt?: ApiWorkflow
  actualPrompt?: ApiWorkflow
  partialExecutionTargets?: string[]
  promptId?: string
  outputs: RunOutput[]
  error?: { phase: 'prepare' | 'submit' | 'execute'; code: string; message: string }
}

export type PreparedRun = Pick<GenerationRun,
  'createdAt' | 'workflowId' | 'documents' | 'workflow' | 'submittedPrompt' | 'partialExecutionTargets'>
export type RunSummary = Pick<GenerationRun,
  'submissionId' | 'revision' | 'createdAt' | 'updatedAt' | 'workflowId' | 'state' | 'promptId' | 'outputs' | 'error'>
type SubmissionError = { phase: 'submit'; code: string; message: string }
export type SubmissionEvent =
  | { kind: 'accepted'; promptId: string }
  | { kind: 'rejected' | 'unknown'; error: SubmissionError }

export interface RunPage {
  items: RunSummary[]
  nextCursor: string | null
  unreadable?: Array<{ id: string; code: string; message: string }>
}
