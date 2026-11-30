import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const [playwrightPath, browserExecutable, hostUrl = 'http://127.0.0.1:8188', mode] = process.argv.slice(2)
if (!playwrightPath || !browserExecutable) {
  throw new Error('Usage: node scripts/build_production_workflow.mjs PLAYWRIGHT_INDEX BROWSER_EXECUTABLE [COMFY_URL] [--refresh]')
}
const refresh = mode === '--refresh'

const filename = 'portrait-production.json'
const { chromium } = await import(pathToFileURL(resolve(playwrightPath)).href)
const browser = await chromium.launch({ executablePath: browserExecutable })
const fixture = new URL('../fixtures/runtime-baseline/', import.meta.url)
const workflowDir = new URL('../workflows/', import.meta.url)
const outputFile = new URL(filename, workflowDir)
const save = (name, value) => writeFile(new URL(name, fixture), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
const baseline = JSON.parse(await readFile(refresh ? outputFile : new URL('workflow.json', fixture), 'utf8'))
const localAssets = JSON.parse(await readFile(new URL('local-assets.json', fixture), 'utf8'))
if (!refresh) delete baseline.id
if (!refresh && baseline.extra) {
  delete baseline.extra.linearData
  delete baseline.extra.linearMode
}
const builder = stripTypeScriptTypes(await readFile(new URL('../frontend/src/comfy/workflowBuilder.ts', import.meta.url), 'utf8'))
try {
  const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1800, height: 1200 } })
  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') console.error(message.text())
  })
  page.on('pageerror', error => console.error(error))
  await page.route('**/prompt-ide-workflow-builder.mjs', route => route.fulfill({
    contentType: 'text/javascript', body: builder,
  }))
  await page.goto(hostUrl)
  await page.exposeFunction('capturePromptIDEFlat', prompt => save('production-flat-prompt.json', prompt))
  await page.waitForFunction(() => {
    const app = window.comfyAPI?.app?.app
    return Boolean(app?.canvas && app.rootGraph?.nodes.length)
  }, undefined, { timeout: 90000 })

  const built = await page.evaluate(async ({ baseline, localAssets, filename, refresh }) => {
    const { app } = await import('/scripts/app.js')
    const { api } = await import('/scripts/api.js')
    const { ComfyWidgets: widgets } = await import('/scripts/widgets.js')
    const { productionWorkflowCommand, layoutProductionWorkflow, restoreProductionSeedControls } = await import('/prompt-ide-workflow-builder.mjs')
    await app.loadGraphData(baseline, true, refresh, filename)
    async function arrangeApplicationControls(preserveSelections) {
      const outputIds = [24, 75, 77]
      const byTitle = title => app.rootGraph.nodes.find(node => node.title === title)
      const modes = app.rootGraph.nodes.find(node => node.type === 'PromptIDEWorkflowModes')
      const widgetSets = [
        [modes, ['source', 'pose_source']],
        ...[1, 2].map(id => [app.rootGraph.getNodeById(id), ['value']]),
        [byTitle('主生成'), ['seed', 'steps', 'cfg']],
        [modes, ['controlnet_enabled', 'ipadapter_enabled', 'mask_erase_enabled', 'wash_enabled', 'upscale_enabled', 'face_enabled', 'img2img_denoise']],
        ...[3, 4, 5, 6, 7, 90, 91].map(id => [app.rootGraph.getNodeById(id), ['value']]),
        [byTitle('基础模型'), ['checkpoint', 'character_lora', 'style_lora']],
        [byTitle('洗平'), ['denoise']], [byTitle('分块精修'), ['upscale_by', 'denoise']], [byTitle('修脸'), ['denoise']],
        ...[8, 14, 25, 35, 92].map(id => [app.rootGraph.getNodeById(id), ['image']]),
      ]
      const order = widgetSets.flatMap(([node, names]) => names.map(name => {
        const widget = node?.widgets?.find(widget => widget.name === name)
        if (!widget?.widgetId) throw new Error(`The App Mode builder cannot resolve ${node?.title}.${name}`)
        return [widget.widgetId, widget.name]
      }))
      // The native 1.59.6 builder persists the live selections, including existing field customizations.
      const vue = document.querySelector('#vue-app').__vue_app__
      const store = vue.config.globalProperties.$pinia._s.get('appMode')
      if (!store) throw new Error('The native App Mode builder is unavailable')
      store.enterBuilder()
      if (preserveSelections) {
        const ranks = new Map(order.map(([id], index) => [id, index]))
        store.selectedInputs = [...store.selectedInputs].sort(([a], [b]) =>
          (ranks.get(a) ?? order.length) - (ranks.get(b) ?? order.length))
      } else {
        store.selectedInputs = order
        store.selectedOutputs = outputIds.map(id => app.rootGraph.getNodeById(id).id)
      }
      await new Promise(resolve => requestAnimationFrame(resolve))
      const selected = app.rootGraph.extra.linearData
      if (selected?.inputs.length !== order.length || selected?.outputs.length !== outputIds.length) {
        throw new Error('The native App Mode builder did not save the selected inputs and outputs')
      }
      store.exitBuilder()
      await new Promise(resolve => requestAnimationFrame(resolve))
      app.rootGraph.extra.linearMode = true
      return selected
    }
    if (refresh) {
      layoutProductionWorkflow({ app, api, widgets })
      restoreProductionSeedControls({ app, api, widgets })
      const appSelections = await arrangeApplicationControls(true)
      const promptNode = app.rootGraph.nodes.find(node => node.type === 'PromptIDE')
      const freeze = promptNode?.widgets?.find(widget => widget.name === 'document_json')?.value
      if (typeof freeze !== 'string' || !freeze) throw new Error('The release editor did not initialize the document widget')
      const { positive, negative } = JSON.parse(freeze)
      if (positive !== promptNode.widgets.find(widget => widget.name === 'positive')?.value
        || negative !== promptNode.widgets.find(widget => widget.name === 'negative')?.value) {
        throw new Error('The document freeze does not match the node’s original positive and negative text')
      }
      return { ...(await app.graphToPrompt()), appSelections }
    }
    for (const [id, image] of Object.entries(localAssets)) {
      const node = app.rootGraph.getNodeById(Number(id))
      const widget = node.widgets?.find(widget => widget.name === 'image')
      if (!widget) throw new Error(`Image widget missing on ${id}`)
      widget.value = image
      widget.callback?.(image, app.canvas, node)
    }

    const command = productionWorkflowCommand({ app, api, widgets }, async () => {
      const flatPrompt = (await app.graphToPrompt()).output
      await window.capturePromptIDEFlat(flatPrompt)
    })
    let build
    app.registerExtension({ name: 'PromptIDE.WorkflowBuilder', commands: [{
      ...command,
      function: () => (build = command.function()),
    }] })
    await app.extensionManager.command.execute(command.id)
    if (!build) throw new Error(`Native command ${command.id} did not start a build`)
    const result = await build
    const selected = await arrangeApplicationControls(false)
    const data = await app.graphToPrompt()
    return { ...result, ...data, appSelections: selected }
  }, { baseline, localAssets, filename, refresh })

  await save('production-expanded-prompt.json', built.output)
  await save('app-mode-selections.json', built.appSelections)
  if (!refresh) {
    await save('production-node-map.json', built.nodeMap)
  }
  await mkdir(workflowDir, { recursive: true })
  const downloadPromise = page.waitForEvent('download')
  const asksFilename = await page.evaluate(() => window.comfyAPI.app.app.extensionManager.setting.get('Comfy.PromptFilename'))
  const exportCommand = page.evaluate(() => window.comfyAPI.app.app.extensionManager.command.execute('Comfy.ExportWorkflow'))
  if (asksFilename) {
    const textbox = page.getByRole('dialog').getByRole('textbox')
    await textbox.fill(filename)
    await textbox.press('Enter')
  }
  await exportCommand
  const download = await downloadPromise
  await download.saveAs(fileURLToPath(outputFile))

  const exported = JSON.parse(await readFile(outputFile, 'utf8'))
  const readback = await page.evaluate(async ({ exported, filename }) => {
    const { app } = await import('/scripts/app.js')
    await app.loadGraphData(exported, true, false, filename)
    const result = await app.graphToPrompt()
    const store = document.querySelector('#vue-app').__vue_app__.config.globalProperties.$pinia._s.get('appMode')
    const configured = store.pruneLinearData(result.workflow.extra.linearData)
    if (configured.inputs.length !== exported.extra.linearData.inputs.length || configured.outputs.length !== 3
        || result.workflow.extra.linearMode !== true) {
      throw new Error('The native App Mode builder lost a selection on readback')
    }
    return result
  }, { exported, filename })
  await save('production-readback-prompt.json', readback.output)
  await save('production-readback-workflow.json', readback.workflow)
  console.log(`Exported ${fileURLToPath(outputFile)} using the native ComfyUI menu`)
} finally {
  await browser.close()
}
