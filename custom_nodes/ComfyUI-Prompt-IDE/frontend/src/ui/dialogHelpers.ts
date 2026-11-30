let displayTransitionSupport: boolean | undefined

export function canTransitionDisplay(): boolean {
  if (displayTransitionSupport !== undefined) return displayTransitionSupport
  if (typeof window === 'undefined' || !window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false
  }
  const probe = document.createElement('div')
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;'
  document.body.appendChild(probe)
  getComputedStyle(probe).display
  probe.style.display = 'none'
  displayTransitionSupport = getComputedStyle(probe).display === 'block'
  probe.remove()
  return displayTransitionSupport
}

export function supportsTopLayerExit(): boolean {
  return typeof window !== 'undefined' && Boolean(window.CSS?.supports?.('overlay', 'auto')) && canTransitionDisplay()
}

export function installDialogLightDismiss(
  dialog: HTMLDialogElement,
  onRequestClose: () => void = () => dialog.close(),
): () => void {
  dialog.setAttribute('closedby', 'any')
  if ('closedBy' in HTMLDialogElement.prototype) return () => {}

  const isOutside = (event: PointerEvent) => {
    const rect = dialog.getBoundingClientRect()
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
  }
  let pressedOutside = false
  const onPointerDown = (event: PointerEvent) => {
    pressedOutside = isOutside(event)
  }
  const onPointerUp = (event: PointerEvent) => {
    if (!pressedOutside || !isOutside(event)) return
    pressedOutside = false
    if (!dialog.querySelector('[data-prompt-ide-composing]')) onRequestClose()
  }
  dialog.addEventListener('pointerdown', onPointerDown)
  dialog.addEventListener('pointerup', onPointerUp)
  return () => {
    dialog.removeEventListener('pointerdown', onPointerDown)
    dialog.removeEventListener('pointerup', onPointerUp)
  }
}

export async function closeDialogGracefully(dialog: HTMLDialogElement): Promise<void> {
  if (!dialog.open) return
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '')
    const animations = dialog.getAnimations?.({ subtree: true }) ?? []
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((animation) => animation.finished)),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ])
    }
    if (!dialog.hasAttribute('data-closing')) return
    dialog.removeAttribute('data-closing')
  }
  if (dialog.open) dialog.close()
}
