import { viewFileUrl } from '../http'
import { applyTheme } from '../ui/theme'
import { listRuns, watchRuns } from './history'
import type { ComfyHost } from './host'
import { mountApplicationEditor } from './panel'
import type { RunOutput } from './runTypes'
import { rootGraph } from './workflowIdentity'
import appStylesheet from './appMode.css?url&no-inline'

const desktopPanel = '[data-testid="linear-workspace-column"] [data-testid="linear-center-panel"]'
const mobilePanel = '[data-testid="linear-mobile"] #mobile-app-control-panel'

interface ApplicationEditor {
  update(): void
  focus(): boolean
  dispose(): void
}

export function appLayoutRoot(container: HTMLElement): Element | null {
  return container.closest('[data-testid="linear-workspace-column"], [data-testid="linear-mobile"]')
}

export function findAppRunControl(container: HTMLElement): HTMLElement | undefined {
  return appLayoutRoot(container)?.querySelector<HTMLElement>('[data-testid="linear-run-button"]') ?? undefined
}

export function triggerAppRunControl(container: HTMLElement): boolean {
  const controls = findAppRunControl(container)
  const button = controls?.querySelector('[data-testid="linear-run-button-icon"]')?.closest('button')
  if (!button) return false
  button.click()
  return true
}

export function installApplicationEditor(host: ComfyHost): ApplicationEditor {
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = appStylesheet
  document.head.append(style)

  let parent: HTMLElement | undefined
  let previewParent: HTMLElement | undefined
  let slot: HTMLElement | undefined
  let emptyPreview: HTMLElement | undefined
  let result: HTMLElement | undefined
  let unmount: (() => void) | undefined
  let scheduled = false
  let recentWorkflowId: string | undefined
  let latestRequest = 0

  function clear() {
    latestRequest++
    recentWorkflowId = undefined
    unmount?.()
    slot?.remove()
    emptyPreview?.remove()
    result?.remove()
    parent?.removeAttribute('data-prompt-ide-app-layout')
    previewParent?.removeAttribute('data-prompt-ide-app-preview')
    parent = previewParent = slot = emptyPreview = result = undefined
    unmount = undefined
  }

  function showResult(output?: RunOutput) {
    if (!result) return
    result.replaceChildren()
    result.hidden = !output
    if (!output) return
    const url = viewFileUrl(output)
    const image = document.createElement('img')
    image.alt = output.filename
    image.decoding = 'async'
    image.src = url
    const link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener'
    link.append(image)
    const caption = document.createElement('figcaption')
    caption.textContent = '此工作流最近生成'
    result.append(link, caption)
  }

  async function fetchRecentOutput(workflowId: string) {
    const request = ++latestRequest
    const app = rootGraph(host.app).extra?.linearData as { outputs?: Array<string | number> } | undefined
    const preferredOutput = String(app?.outputs?.at(-1) ?? '')
    let cursor: string | undefined
    do {
      const response = await listRuns(cursor, 100)
      if (request !== latestRequest || !response.ok) return
      for (const run of response.data.items) {
        if (run.workflowId !== workflowId || run.state !== 'succeeded') continue
        const savedImage = run.outputs.find(output => output.type === 'output' && output.nodeExecutionId === preferredOutput)
          ?? run.outputs.findLast(output => output.type === 'output')
        if (savedImage) { showResult(savedImage); return }
      }
      cursor = response.data.nextCursor ?? undefined
    } while (cursor)
    showResult()
  }

  function refreshResult() {
    if (recentWorkflowId && previewParent?.querySelector('[data-testid="linear-welcome"]')) {
      void fetchRecentOutput(recentWorkflowId).catch((error) => {
        console.warn('[PromptIDE] Failed to fetch recent app output:', error)
      })
    }
  }

  function sync() {
    const mode = host.app.extensionManager.workflow?.activeWorkflow?.activeMode
    const desktop = document.querySelector<HTMLElement>(desktopPanel)
    const target = mode?.startsWith('builder:')
      ? null : desktop ?? document.querySelector<HTMLElement>(mobilePanel)
    if (!target) {
      if (parent) clear()
      return
    }
    const preview = desktop ?? target.closest('[data-testid="linear-mobile"]')
      ?.querySelector<HTMLElement>('#mobile-app-preview-panel') ?? target
    if (target !== parent || preview !== previewParent || !slot?.isConnected) {
      clear()
      parent = target
      previewParent = preview
      parent.dataset.promptIdeAppLayout = desktop ? 'desktop' : 'mobile'
      previewParent.dataset.promptIdeAppPreview = ''
      slot = document.createElement('section')
      slot.className = 'prompt-ide-app-slot'
      slot.setAttribute('aria-label', 'Prompt IDE')
      slot.tabIndex = -1
      applyTheme(slot)
      result = document.createElement('figure')
      result.className = 'prompt-ide-app-result'
      result.hidden = true
      applyTheme(result)
      emptyPreview = document.createElement('section')
      emptyPreview.className = 'prompt-ide-app-preview-empty'
      applyTheme(emptyPreview)
      const previewTitle = document.createElement('h2')
      previewTitle.textContent = '生成预览'
      const previewMessage = document.createElement('p')
      previewMessage.textContent = '生成后，图像会显示在这里。'
      emptyPreview.append(previewTitle, previewMessage)
      previewParent.prepend(emptyPreview, result)
      parent.prepend(slot)
      unmount = mountApplicationEditor(slot, host)
    }

    const graph = rootGraph(host.app)
    const workflowId = graph.id
    if (workflowId === recentWorkflowId) return
    recentWorkflowId = workflowId
    latestRequest++
    showResult()
    if (workflowId) {
      void fetchRecentOutput(workflowId).catch((error) => {
        console.warn('[PromptIDE] Failed to load workflow preview output:', error)
      })
    }
    if (!desktop && slot.closest('[inert]') && preview.querySelector('[data-testid="linear-welcome"]')) {
      target.closest('[data-testid="linear-mobile"]')?.querySelector<HTMLElement>('#mobile-app-control-tab')?.click()
    }
  }

  function update() {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => { scheduled = false; sync() })
  }

  const observer = new MutationObserver(mutations => {
    if (mutations.some(({ target }) => !slot?.contains(target) && !result?.contains(target))) update()
  })
  observer.observe(document.getElementById('vue-app') ?? document.body, { childList: true, subtree: true })
  const unwatchRuns = watchRuns(refreshResult)
  update()

  function focus() {
    if (!slot?.isConnected) return false
    const editor = slot
    if (editor.closest('[inert]')) {
      document.getElementById('mobile-app-control-tab')?.click()
      requestAnimationFrame(() => editor.focus())
    } else editor.focus()
    return true
  }

  function dispose() {
    observer.disconnect()
    unwatchRuns()
    clear()
    style.remove()
  }

  return { update, focus, dispose }
}
