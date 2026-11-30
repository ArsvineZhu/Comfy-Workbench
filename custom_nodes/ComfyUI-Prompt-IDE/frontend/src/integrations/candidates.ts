import type { InsertItemsCommand, ItemDraft } from '../../../contracts/document'
import type { CandidateSelection, TagCategory } from '../../../contracts/integrations'

export const categoryLabels: Record<TagCategory, string> = {
  General: '通用', Artist: '画师', Copyright: '作品', Character: '角色', Meta: '元数据', Unknown: '未知',
}

export function toItemDraft({ candidate, insertionText }: CandidateSelection): ItemDraft {
  return {
    raw: insertionText ?? candidate.canonical,
    interpretation: { kind: 'tag', canonical: candidate.canonical },
    origin: {
      kind: 'search',
      provider: candidate.source.provider,
      query: candidate.source.query,
      externalId: candidate.id,
    },
    categories: [{ key: candidate.category, label: categoryLabels[candidate.category] }],
  }
}

export function createInsertCommand(
  target: InsertItemsCommand['target'],
  selections: CandidateSelection[],
): InsertItemsCommand {
  return { type: 'insert-items', target, items: selections.map(toItemDraft) }
}
