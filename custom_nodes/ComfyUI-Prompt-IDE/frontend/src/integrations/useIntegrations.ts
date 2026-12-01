import type { ApiResult, DocumentStore, InsertTarget } from '../../../contracts/document'
import type { HostTarget } from '../../../contracts/host'
import type { CandidateSelection, ImageCandidate, PromptPairCandidate } from '../../../contracts/integrations'
import { freezeDocument, importRawPrompt } from '../document/compile'
import { newId } from '../document/model'
import { openFrozenDocument } from '../document/registry'
import { validateFreeze } from '../document/validate'
import { configureAssetUrl } from '../http'
import { applyModelSelection, applyReference, applyTriggerWords, editResult, type IntegrationHostInputs } from './applySelection'
import { createInsertCommand } from './candidates'
import { failure, success } from './upstream'

interface IntegrationTarget {
  key: string;
  label: string;
  role: 'reference' | 'lora' | 'checkpoint' | 'weight';
  weightTargetKeys?: readonly string[];
  target: HostTarget;
}

interface IntegrationHost {
  hostInputs: IntegrationHostInputs;
  targets(store: DocumentStore): IntegrationTarget[];
  loadWorkflow(workflow: Record<string, unknown>, store: DocumentStore): Promise<void>;
  assetUrl?(path: string): string;
}

let host: IntegrationHost | undefined

export function configureIntegrations(environment: IntegrationHost) {
  host = environment
  if (environment.assetUrl) configureAssetUrl(environment.assetUrl)
}

export function useIntegrations(store: DocumentStore) {
  return {
    targets: () => host?.targets(store) ?? [],
    readWeight(target: HostTarget) {
      try {
        const value = host?.hostInputs.readHostInput(target)
        return typeof value === 'number' ? value : undefined
      } catch {
        return undefined
      }
    },
    insertCandidates(target: InsertTarget | null, selections: CandidateSelection[]) {
      if (!target) return failure('TARGET_MISSING', '请在编辑器选中插入目标。', { retryable: false })
      return editResult(store.dispatch(createInsertCommand(target, selections)))
    },
    reference(image: ImageCandidate, target: HostTarget, signal?: AbortSignal) {
      return host
        ? applyReference(image, target, store, host.hostInputs, signal)
        : Promise.resolve(failure('PROVIDER_UNAVAILABLE', '工作流输入尚未连接。'))
    },
    model(selection: Parameters<typeof applyModelSelection>[2]) {
      return host ? applyModelSelection(store, host.hostInputs, selection)
        : failure('PROVIDER_UNAVAILABLE', '工作流输入尚未连接。')
    },
    triggers(...args: Parameters<typeof applyTriggerWords> extends [DocumentStore, ...infer Args] ? Args : never) {
      return applyTriggerWords(store, ...args)
    },
    restore(value: unknown, asNew = false): ApiResult<DocumentStore | undefined> {
      try {
        const frozen = validateFreeze(value)
        return asNew ? success(openFrozenDocument(frozen, 'generation', store.session.binding))
          : editResult(store.restoreSnapshot(frozen))
      } catch {
        return failure('INVALID_DOCUMENT', '图片中的作品快照无法读取。', { retryable: false })
      }
    },
    importText(pair: PromptPairCandidate, asset: ImageCandidate) {
      const document = store.session.document
      const origin = { kind: 'import' as const, source: `Majoor · ${asset.name}`, nodeId: pair.sourceNodeId }
      const imported = importRawPrompt({
        positive: pair.positive, negative: pair.negative,
        origin: { positive: { ...origin, field: 'positive' }, negative: { ...origin, field: 'negative' } },
      }, { documentId: document.id, title: document.title, newId })
      const snapshot = freezeDocument({
        ...document, blocks: [...document.blocks, ...imported.blocks],
      }, { freezeId: newId(), createdAt: new Date().toISOString() })
      return editResult(store.restoreSnapshot(snapshot))
    },
    async loadWorkflow(workflow: Record<string, unknown>) {
      if (!host) return failure('PROVIDER_UNAVAILABLE', '工作流加载器尚未连接。')
      try {
        await host.loadWorkflow(workflow, store)
        return success(undefined)
      } catch (error) {
        return failure('WORKFLOW_CHANGED', error instanceof Error ? error.message : '无法载入图片中的工作流。')
      }
    },
  }
}

export type IntegrationActions = ReturnType<typeof useIntegrations>
