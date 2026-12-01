import { installDialogLightDismiss } from '../ui/dialogHelpers'
import { applyTheme } from '../ui/theme'
import type { ComfyHost, ComfyNode } from './host'

let activeDialog: HTMLDialogElement | undefined

export function mountSidebar(container: HTMLElement, host: ComfyHost): () => void {
  return mountPanel(container, host, false)
}

export function mountApplicationEditor(container: HTMLElement, host: ComfyHost): () => void {
  return mountPanel(container, host, true, { surface: 'app' })
}

type PanelOptions = { node?: ComfyNode; surface?: 'app'; closeEditor?: () => void; onMounted?: () => void }

function mountPanel(container: HTMLElement, host: ComfyHost, expanded: boolean, options: PanelOptions = {}) {
  const { node, surface, closeEditor, onMounted } = options
  let disposed = false
  let unmount: (() => void) | undefined
  container.setAttribute('aria-busy', 'true')
  void import('./editorView').then(({ mountEditor, preferNode }) => {
    if (disposed) return
    if (node) preferNode(host, node)
    unmount = mountEditor(container, host, expanded, target => openEditorForActiveBinding(host, target), {
      node, surface, closeEditor,
    })
    onMounted?.()
  }).catch((error) => {
    console.warn('[PromptIDE] Failed to load editor view:', error)
    if (!disposed) container.textContent = '无法加载编辑器。请刷新 ComfyUI 后重试。'
  }).finally(() => {
    if (!disposed) container.removeAttribute('aria-busy')
  })
  return () => {
    disposed = true
    container.removeAttribute('aria-busy')
    unmount?.()
  }
}

export function openEditorForActiveBinding(host: ComfyHost, node?: ComfyNode) {
  if (activeDialog?.open) return
  const focus = document.activeElement
  const dialog = document.createElement('dialog')
  activeDialog = dialog
  dialog.className = 'prompt-ide-dialog'
  dialog.setAttribute('aria-label', 'Prompt IDE')
  applyTheme(dialog)

  const container = document.createElement('div')
  container.tabIndex = -1
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'prompt-ide-close'
  close.textContent = '关闭'
  close.onclick = () => dialog.close()
  dialog.append(close, container)
  document.body.append(dialog)

  const cleanupLightDismiss = installDialogLightDismiss(dialog, () => dialog.close())
  const unmount = mountPanel(container, host, true, {
    node,
    closeEditor: () => dialog.close(),
    onMounted: () => {
      const wasFocused = document.activeElement === close
      close.remove()
      if (wasFocused) container.focus()
    },
  })

  dialog.addEventListener('cancel', event => {
    if (dialog.querySelector('[data-prompt-ide-composing]')) event.preventDefault()
  })
  dialog.addEventListener('close', () => {
    cleanupLightDismiss()
    unmount()
    dialog.remove()
    activeDialog = undefined
    if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
  }, { once: true })
  dialog.showModal()
}
