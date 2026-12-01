export type PieTheme = 'dark' | 'light'

let explicitTheme: PieTheme | null = null

function parseColorLuminance(value: string): number | null {
  const match = value.match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)/i)
  if (!match) {
    const hex = value.trim().match(/^#([0-9a-f]{3,8})$/i)
    if (!hex) return null
    const raw = hex[1]
    if (!raw) return null
    const expanded = raw.length <= 4
      ? raw.slice(0, 3).split('').map((c) => parseInt(c + c, 16))
      : [parseInt(raw.slice(0, 2), 16), parseInt(raw.slice(2, 4), 16), parseInt(raw.slice(4, 6), 16)]
    const [r = 0, g = 0, b = 0] = expanded
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  }
  const r = Number(match[1])
  const g = Number(match[2])
  const b = Number(match[3])
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}

function detectHostTheme(): PieTheme {
  if (explicitTheme) return explicitTheme
  if (typeof document === 'undefined') return 'dark'

  const docRoot = document.documentElement
  const candidates = [document.body, docRoot]
  for (const node of candidates) {
    if (!node) continue
    const style = getComputedStyle(node)
    if (style.colorScheme === 'dark' || style.colorScheme === 'light') return style.colorScheme
    for (const token of ['--comfy-menu-bg', '--bg-color']) {
      const value = style.getPropertyValue(token).trim()
      const lum = value ? parseColorLuminance(value) : null
      if (lum !== null) return lum < 0.5 ? 'dark' : 'light'
    }
    const bgLum = parseColorLuminance(style.backgroundColor)
    if (bgLum !== null && !/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/i.test(style.backgroundColor)) {
      return bgLum < 0.5 ? 'dark' : 'light'
    }
  }

  if (docRoot.classList.contains('dark-theme') || docRoot.classList.contains('dark')) return 'dark'
  if (docRoot.classList.contains('light-theme') || docRoot.classList.contains('light')) return 'light'
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

export function applyTheme(element: HTMLElement | null | undefined, theme?: PieTheme): PieTheme {
  const ancestorTheme = element?.parentElement?.closest<HTMLElement>('[data-pie-theme]')?.dataset.pieTheme
  const inherited = ancestorTheme === 'dark' || ancestorTheme === 'light' ? ancestorTheme : undefined
  const resolved = theme ?? inherited ?? detectHostTheme()
  if (element) {
    if (theme === undefined && inherited) {
      delete element.dataset.pieTheme
      element.style.removeProperty('color-scheme')
    } else {
      element.dataset.pieTheme = resolved
      element.style.colorScheme = resolved
    }
  }
  return resolved
}

let stopFollowingHostTheme: (() => void) | undefined

export function followHostTheme(): () => void {
  if (stopFollowingHostTheme) return stopFollowingHostTheme
  const refresh = () => {
    const theme = detectHostTheme()
    for (const surface of document.querySelectorAll<HTMLElement>('[data-pie-theme]')) {
      if (surface.dataset.pieTheme !== theme) applyTheme(surface, theme)
    }
  }
  const observer = new MutationObserver(refresh)
  const options = { attributeFilter: ['style', 'class'] }
  observer.observe(document.documentElement, options)
  observer.observe(document.body, options)
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')
  media?.addEventListener('change', refresh)
  const dispose = () => {
    observer.disconnect()
    media?.removeEventListener('change', refresh)
    if (stopFollowingHostTheme === dispose) stopFollowingHostTheme = undefined
  }
  stopFollowingHostTheme = dispose
  return dispose
}

export function setThemeOverride(theme: PieTheme | null): void {
  explicitTheme = theme
}
