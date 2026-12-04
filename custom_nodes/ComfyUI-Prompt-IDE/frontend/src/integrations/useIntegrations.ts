import type { ApiResult, DocumentStore, InsertTarget, Polarity } from '../../../contracts/document'
import type { HostTarget } from '../../../contracts/host'
import type { CandidateSelection, ImageCandidate, PromptPairCandidate } from '../../../contracts/integrations'
import type { LocalBlock, PromptBlock, PromptDocument, PromptGroup } from '../document/types'
import { freezeDocument, importRawPrompt } from '../document/compile'
import { createPresetGroup, promptGroupCatalog, resolveGroupGuide } from '../document/groupCatalog'
import { deduplicateGroupIds, descendants, lockPath, newBlock, newId, newItem, newTokenRun, pair } from '../document/model'
import { openFrozenDocument } from '../document/registry'
import { validateFreeze } from '../document/validate'
import { configureAssetUrl } from '../http'
import { applyModelSelection, applyReference, applyTriggerWords, editResult, type IntegrationHostInputs } from './applySelection'
import { createInsertCommand, toItemDraft } from './candidates'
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
    insertGroupedCandidates(
      entries: Array<{ groupKey: string; polarity: Polarity; selections: CandidateSelection[] }>,
    ): ApiResult<{ inserted: number; createdGroups: number }> {
      if (!entries.some((entry) => entry.selections.length > 0)) {
        return success({ inserted: 0, createdGroups: 0 })
      }
      const nextDoc: PromptDocument = structuredClone(store.session.document)
      const isUnlocked = (block: PromptBlock) =>
        !descendants(nextDoc, { kind: 'block', instanceId: block.id }).some((target) => lockPath(nextDoc, target).length > 0)
      const matchesKey = (group: PromptGroup, key: string) =>
        resolveGroupGuide(group)?.key === key || group.categories.some((category) => category.key === key)

      let fallbackBlock: LocalBlock | undefined = nextDoc.blocks.find(
        (block): block is LocalBlock => block.kind === 'local' && isUnlocked(block),
      )
      let appendFallback = false
      let inserted = 0
      let createdGroups = 0

      for (const entry of entries) {
        if (!entry.selections.length) continue
        let targetGroup: PromptGroup | undefined
        for (const block of nextDoc.blocks) {
          if (block.kind === 'local' && isUnlocked(block)) {
            targetGroup = block.content.groups.find((group) => matchesKey(group, entry.groupKey))
            if (targetGroup) break
          }
        }
        if (!targetGroup) {
          if (!fallbackBlock) {
            fallbackBlock = {
              ...newBlock(newId()),
              kind: 'local',
              label: null,
              content: { groupSeparator: pair(() => '\n'), groups: [] },
            }
            appendFallback = true
          }
          const preset = promptGroupCatalog.find((item) => item.key === entry.groupKey)
          const created = createPresetGroup(preset?.key ?? entry.groupKey, preset?.title ?? entry.groupKey)
          deduplicateGroupIds(created, fallbackBlock.content.groups, newId)
          const catalogOrder = new Map(promptGroupCatalog.map((item, idx) => [item.key, idx]))
          const wantedOrder = catalogOrder.get(entry.groupKey) ?? Number.MAX_SAFE_INTEGER
          const insertIdx = fallbackBlock.content.groups.findIndex((existing) => {
            const key = resolveGroupGuide(existing)?.key ?? existing.categories[0]?.key ?? ''
            return (catalogOrder.get(key) ?? Number.MAX_SAFE_INTEGER) > wantedOrder
          })
          if (insertIdx < 0) fallbackBlock.content.groups.push(created)
          else fallbackBlock.content.groups.splice(insertIdx, 0, created)
          targetGroup = created
          createdGroups += 1
        }

        const lane = targetGroup.lanes[entry.polarity]
        const existingTokens = new Set<string>()
        for (const run of lane.runs) {
          if (run.kind === 'opaque') {
            for (const part of run.raw.split(',')) {
              const trimmed = part.trim().toLowerCase()
              if (trimmed) existingTokens.add(trimmed)
            }
          } else {
            for (const item of run.items) {
              if (item.raw.trim()) existingTokens.add(item.raw.trim().toLowerCase())
              if (item.interpretation.kind === 'tag' && item.interpretation.canonical) {
                existingTokens.add(item.interpretation.canonical.trim().toLowerCase())
              }
            }
          }
        }

        const toAdd = entry.selections.filter((selection) => {
          const canon = selection.candidate.canonical.trim().toLowerCase()
          const rawText = (selection.insertionText ?? selection.candidate.canonical).trim().toLowerCase()
          if (!rawText || existingTokens.has(canon) || existingTokens.has(rawText)) return false
          existingTokens.add(canon)
          existingTokens.add(rawText)
          return true
        })
        if (!toAdd.length) continue

        let targetRun = [...lane.runs].reverse().find((run) => run.kind === 'tokens' && !run.locked)
        if (!targetRun || targetRun.kind !== 'tokens') {
          targetRun = newTokenRun(newId(), [])
          lane.runs.push(targetRun)
        }
        for (const selection of toAdd) {
          targetRun.items.push(newItem(toItemDraft(selection), newId()))
          inserted += 1
        }
      }

      if (inserted === 0) {
        return success({ inserted: 0, createdGroups: 0 })
      }
      if (appendFallback && fallbackBlock) {
        nextDoc.blocks.push(fallbackBlock)
      }
      const outcome = editResult(
        store.restoreSnapshot(freezeDocument(nextDoc, { freezeId: newId(), createdAt: new Date().toISOString() })),
      )
      return outcome.ok ? success({ inserted, createdGroups }) : outcome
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
