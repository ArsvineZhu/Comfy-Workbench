import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function captureBaseline(app, api, source) {
  await app.loadGraphData(structuredClone(source))
  const graph = app.rootGraph ?? app.graph
  const widgets = graph.nodes.map(node => ({
    nodeId: String(node.id),
    type: node.type,
    values: (node.widgets ?? []).map(widget => ({ name: widget.name, value: widget.value })),
  }))
  const namedValuesRestore = app.extensionManager.setting.get('Comfy.Workflow.NamedValuesRestore') ?? false
  for (const id of [37, 42, 51, 54]) {
    const node = graph.getNodeById(id)
    const control = node?.widgets?.find(widget => widget.name === 'control_after_generate')
    if (!control) throw new Error(`Seed control missing on ${id}`)
    control.value = 'fixed'
  }
  const { workflow, output: prompt } = await app.graphToPrompt()
  const [systemStats, objectInfo] = await Promise.all(
    ['/system_stats', '/object_info'].map(async url => (await api.fetchApi(url)).json()),
  )
  return { workflow, prompt, widgets, namedValuesRestore, environment: { systemStats, objectInfo } }
}

async function run() {
  const [playwrightPath, browserExecutable, hostUrl = 'http://127.0.0.1:8188'] = process.argv.slice(2)
  if (!playwrightPath || !browserExecutable) {
    throw new Error('Usage: node scripts/capture_workflow_baseline.mjs PLAYWRIGHT_INDEX BROWSER_EXECUTABLE [COMFY_URL]')
  }
  const { chromium } = await import(pathToFileURL(resolve(playwrightPath)).href)
  const browser = await chromium.launch({ executablePath: browserExecutable })
  try {
    const src = new URL('../fixtures/v4-workflow.json', import.meta.url)
    const source = JSON.parse(await readFile(src, 'utf8'))
    const page = await browser.newPage()
    await page.goto(hostUrl)
    await page.waitForFunction(() => {
      const app = window.comfyAPI?.app?.app
      return Boolean(app?.canvas && app.rootGraph?.nodes.length)
    }, undefined, { timeout: 90000 })
    const baseline = await page.evaluate(async ({ functionSource, source }) => {
      const { app } = await import('/scripts/app.js')
      const { api } = await import('/scripts/api.js')
      const capture = (0, eval)(`(${functionSource})`)
      return capture(app, api, source)
    }, { functionSource: captureBaseline.toString(), source })
    const directory = new URL('../fixtures/runtime-baseline/', import.meta.url)
    await mkdir(directory, { recursive: true })
    for (const [filename, value] of Object.entries({
      'workflow.json': baseline.workflow,
      'api-prompt.json': baseline.prompt,
      'widgets.json': { namedValuesRestore: baseline.namedValuesRestore, nodes: baseline.widgets },
      'environment.json': baseline.environment,
    })) {
      await writeFile(new URL(filename, directory), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    }
  } finally {
    await browser.close()
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await run()
