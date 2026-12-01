import { describe, expect, it } from 'vitest'
import { freezeDocument, importRawPrompt } from '../document/compile'
import { captureSubmission } from './queue'
import type { ApiWorkflow } from './runTypes'
import type { WorkflowJson } from './host'

const timestamp = '2026-11-28T15:00:00Z'
function frozen(positive: string) {
  const newId = () => crypto.randomUUID()
  return freezeDocument(importRawPrompt({
    positive,
    negative: 'uneven lighting\r\nlow contrast',
    origin: { positive: { kind: 'manual' }, negative: { kind: 'manual' } },
  }, { documentId: newId(), title: 'Test', newId }), { freezeId: newId(), createdAt: timestamp })
}

describe('queue serialization boundary', () => {
  it('resolves freeze externally, updates API inputs, and keeps serialized PromptIDE nodes scrubbed', () => {
    const first = frozen('original\r\nlight_green')
    const second = frozen('later text')
    const workflow: WorkflowJson = {
      id: 'workflow-id',
      nodes: [{
        id: 11,
        type: 'PromptIDE',
        widgets_values: ['', ''],
        widgets_values_named: { positive: '', negative: '' },
      }],
      extra: { other_extension: { preview: false }, prompt_ide: { bindings: { scene: {} } } },
    }
    const output: ApiWorkflow = {
      '11': { class_type: 'PromptIDE', inputs: { positive: second.positive, negative: second.negative } },
      '12': { class_type: 'SaveImage', inputs: { filename_prefix: 'comfy' } },
    }
    const options = { partialExecutionTargets: ['12'] }
    const submission = captureSubmission(
      { workflow, output },
      options,
      { submissionId: 'submitted-ext', createdAt: timestamp },
      (_executionId, nodeLocatorId) => (nodeLocatorId === '11' ? first : null),
    )

    expect(submission.data.output['11']?.inputs).toEqual({ positive: first.positive, negative: first.negative })
    expect(output['11']?.inputs.positive).toBe(second.positive)
    expect(submission.run.documents).toEqual([{ nodeExecutionId: '11', freeze: first }])
    expect(submission.data.workflow.extra?.other_extension).toEqual({ preview: false })
    expect(submission.data.workflow.extra?.prompt_ide).toMatchObject({
      bindings: { scene: {} },
      run: { submissionId: 'submitted-ext', createdAt: timestamp },
    })
    const extraPromptIde = submission.data.workflow.extra?.prompt_ide as Record<string, unknown> | undefined
    const runMeta = extraPromptIde?.run as Record<string, unknown> | undefined
    expect(runMeta).toEqual({ submissionId: 'submitted-ext', createdAt: timestamp })
    expect(Object.hasOwn(runMeta ?? {}, 'documents')).toBe(false)
    expect(submission.data.workflow.nodes[0]?.widgets_values).toEqual(['', ''])
    expect(submission.data.workflow.nodes[0]?.widgets_values_named).toEqual({ positive: '', negative: '' })
    expect(workflow.extra?.prompt_ide).toEqual({ bindings: { scene: {} } })
    expect(submission.run.partialExecutionTargets).toEqual(['12'])
    expect(submission.data.output['12']).toEqual(output['12'])
  })
})
