let segmenter: Intl.Segmenter | undefined

export function keywordKey(value: string): string {
  return value.trim().toLowerCase()
}

export function translationKey(value: string): string {
  return keywordKey(value).replaceAll('\\(', '(').replaceAll('\\)', ')').replace(/\s+/gu, '_')
}

export function keywordTokens(value: string, field?: string): string[] {
  const text = keywordKey(value)
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  const segments = [...segmenter.segment(text.replaceAll('_', ' '))]
    .filter((part) => part.isWordLike)
    .map((part) => part.segment)
  if (field === 'canonical') return [...new Set([text, ...segments])]
  if (field === undefined && text.includes('_')) segments.push(text)
  return [...new Set(segments)]
}
