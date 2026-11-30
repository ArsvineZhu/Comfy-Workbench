import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [playwrightPath, browserExecutable, origin = 'http://127.0.0.1:8189', ...flags] = process.argv.slice(2)
if (!playwrightPath || !browserExecutable) {
  throw new Error('Usage: node scripts/verify_run_history.mjs PLAYWRIGHT_INDEX BROWSER_EXECUTABLE [COMFY_URL] [--require-cache] [--editor-recovery]')
}
const { chromium } = await import(pathToFileURL(resolve(playwrightPath)).href)
const browser = await chromium.launch({ executablePath: browserExecutable })
const namespace = `prompt-ide-verification/${crypto.randomUUID().slice(0, 8)}`
const positiveA = `${namespace}/A`
const positiveB = `${namespace}/B`
const negativeA = 'smudged ink, uneven borders'
const negativeB = 'uneven borders, low contrast'
const activeErrors = []
const request = async path => {
  const response = await fetch(new URL(path, origin))
  assert.ok(response.ok, `${path}: HTTP ${response.status}`)
  return response.json()
}
const runList = async () => (await request('/prompt-ide/runs?limit=100')).data.items

async function waitForRuns(ids) {
  const stop = Date.now() + 60_000
  while (Date.now() < stop) {
    const summaries = await runList()
    const matches = ids.map(id => summaries.find(run => run.promptId === id))
    if (matches.every(run => run?.state === 'succeeded')) {
      return Promise.all(matches.map(async run => (await request(`/prompt-ide/runs/${run.submissionId}`)).data))
    }
    assert.ok(matches.every(run => run?.state !== 'failed'), JSON.stringify(matches))
    await new Promise(done => setTimeout(done, 500))
  }
  throw new Error('Generation history did not reconcile submitted prompt IDs.')
}

async function openEditor(page) {
  await page.evaluate(() => window.comfyAPI.app.app.extensionManager.command.execute('PromptIDE.OpenEditor'))
  const dialog = page.getByRole('dialog', { name: 'Prompt IDE', exact: true })
  await dialog.getByRole('textbox', { name: '作品名称' }).waitFor()
  return dialog
}

async function replacePrompt(page, editor, positive, negative) {
  const options = editor.locator('details.pie-editor-options')
  if (!await options.evaluate(element => element.open)) await options.locator('summary').click()
  await editor.getByRole('button', { name: '整段替换', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '整段替换', exact: true })
  await dialog.getByRole('textbox', { name: '新的正面提示词' }).fill(positive)
  await dialog.getByRole('textbox', { name: '新的负面提示词' }).fill(negative)
  await dialog.getByRole('button', { name: '替换正负文本' }).click()
  await dialog.waitFor({ state: 'hidden' })
}

function waitForPrompt(page) {
  return page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/prompt' && response.request().method() === 'POST')
}

async function promptId(response) {
  assert.equal(response.status(), 200, await response.text())
  return (await response.json()).prompt_id
}

function readFreeze(page, promptNodeId) {
  return page.evaluate(id => {
    const node = window.comfyAPI.app.app.rootGraph.getNodeById(id)
    return JSON.parse(node.widgets.find(widget => widget.name === 'document_json').value)
  }, promptNodeId)
}

async function saveWhileEditing(page, editor, promptNodeId) {
  const submitted = await readFreeze(page, promptNodeId)
  const path = `/prompt-ide/works/${submitted.document.id}`
  const responseReady = Promise.withResolvers()
  const deliverResponse = Promise.withResolvers()
  const pattern = `**${path}`
  const handler = async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    try {
      const response = await route.fetch()
      responseReady.resolve(response.status())
      await deliverResponse.promise
      await route.fulfill({ response })
    } catch (error) {
      responseReady.reject(error)
      await route.abort().catch(() => {})
    }
  }
  await page.route(pattern, handler)
  let afterEdit
  try {
    const saving = page.waitForRequest(req => req.method() === 'PUT' && new URL(req.url()).pathname.endsWith(path))
    await editor.getByRole('button', { name: '保存作品', exact: true }).click()
    const pending = await saving
    assert.deepEqual(pending.postDataJSON().freeze, submitted)
    assert.equal(await responseReady.promise, 201)
    const title = editor.getByRole('textbox', { name: '作品名称' })
    await title.fill('历史验证 · 保存期间继续编辑')
    await title.blur()
    afterEdit = await readFreeze(page, promptNodeId)
    assert.notEqual(afterEdit.freezeId, submitted.freezeId)
    assert.equal(afterEdit.document.id, submitted.document.id)
  } finally {
    deliverResponse.resolve()
  }
  await editor.getByText('已保存提交时的内容。当前更改还未保存。', { exact: true }).waitFor()
  await page.unroute(pattern, handler)
  await editor.getByText('未保存', { exact: true }).waitFor()
  assert.deepEqual((await request(path)).data.freeze, submitted)
  assert.deepEqual(await readFreeze(page, promptNodeId), afterEdit)
  return { submitted, afterEdit, path }
}

async function verifyEditorRecovery(page, editor, promptNodeId, sourceRun) {
  const { submitted, afterEdit, path } = await saveWhileEditing(page, editor, promptNodeId)
  const history = editor.locator('.pie-history')
  const listing = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === '/api/prompt-ide/runs' && response.request().method() === 'GET' && url.searchParams.has('limit')
  })
  await editor.getByRole('button', { name: '生成历史', exact: true }).click()
  const listed = (await (await listing).json()).data.items.filter(item => item.workflowId === sourceRun.workflowId)
  const position = listed.findIndex(item => item.submissionId === sourceRun.submissionId)
  assert.notEqual(position, -1)
  await history.locator(':scope > ul > li > button').nth(position).click()
  const details = history.getByRole('region', { name: '生成详情' })
  const source = sourceRun.documents[0].freeze
  await details.getByText(source.positive, { exact: true }).waitFor()
  await details.getByText(source.negative, { exact: true }).waitFor()

  await details.getByRole('button', { name: '恢复到当前作品', exact: true }).click()
  const restored = await readFreeze(page, promptNodeId)
  assert.notEqual(restored.freezeId, source.freezeId)
  assert.deepEqual(restored.document, { ...source.document, id: afterEdit.document.id, title: afterEdit.document.title })
  assert.deepEqual(restored.sourceMap, source.sourceMap)
  assert.equal(restored.positive, source.positive)
  assert.equal(restored.negative, source.negative)
  await editor.getByRole('button', { name: '撤销', exact: true }).click()
  assert.deepEqual(await readFreeze(page, promptNodeId), afterEdit)

  await editor.getByRole('button', { name: '生成历史', exact: true }).click()
  await details.getByRole('button', { name: '作为新作品继续', exact: true }).click()
  const fork = await readFreeze(page, promptNodeId)
  assert.notEqual(fork.document.id, afterEdit.document.id)
  assert.notEqual(fork.freezeId, source.freezeId)
  assert.deepEqual(fork.document, {
    ...source.document, id: fork.document.id, title: `${source.document.title} · 继续创作`,
  })
  assert.deepEqual(fork.sourceMap, source.sourceMap)
  assert.equal(fork.positive, source.positive)
  assert.equal(fork.negative, source.negative)
  assert.equal(await editor.getByRole('button', { name: '撤销', exact: true }).isDisabled(), true)
  await editor.getByRole('button', { name: '保存作品', exact: true }).click()
  await editor.getByText('作品已保存。', { exact: true }).waitFor()
  assert.deepEqual((await request(`/prompt-ide/works/${fork.document.id}`)).data.freeze, fork)
  assert.deepEqual((await request(path)).data.freeze, submitted)

  const raw = editor.getByRole('textbox', { name: '导入文本 · 正面原文', exact: true })
  await raw.press('End')
  await page.keyboard.type('x')
  assert.equal((await readFreeze(page, promptNodeId)).positive, `${source.positive}x`)
  await raw.press('Home')
  await page.keyboard.type('yz')
  assert.equal((await readFreeze(page, promptNodeId)).positive, `yz${source.positive}x`)
  await raw.press('Control+z')
  assert.equal((await readFreeze(page, promptNodeId)).positive, `${source.positive}x`)
  await raw.press('Control+z')
  assert.deepEqual(await readFreeze(page, promptNodeId), fork)

  const cdp = await page.context().newCDPSession(page)
  let requestsDuringComposition = 0
  const countQueue = req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/prompt') requestsDuringComposition++
  }
  page.on('request', countQueue)
  try {
    await raw.press('End')
    await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
    assert.deepEqual(await readFreeze(page, promptNodeId), fork)
    await raw.press('Control+Enter')
    assert.ok(await editor.locator('[data-prompt-ide-composing]').count() > 0)
    await cdp.send('Input.insertText', { text: '中文' })
    assert.equal((await readFreeze(page, promptNodeId)).positive, `${source.positive}中文`)
    await raw.press('Control+z')
    assert.deepEqual(await readFreeze(page, promptNodeId), fork)
    assert.equal(requestsDuringComposition, 0)
  } finally {
    page.off('request', countQueue)
    await cdp.detach()
  }

  return {
    sourceSubmissionId: sourceRun.submissionId,
    originalDocumentId: afterEdit.document.id,
    submittedFreezeId: submitted.freezeId,
    editDuringSaveFreezeId: afterEdit.freezeId,
    restoredFreezeId: restored.freezeId,
    undoFreezeId: afterEdit.freezeId,
    forkDocumentId: fork.document.id,
    forkFreezeId: fork.freezeId,
    cursorJumpUndo: true,
    requestsDuringComposition,
  }
}

try {
  const extensionScripts = (await request('/extensions')).filter(path => path.includes('/ComfyUI-Prompt-IDE/'))
  assert.deepEqual(extensionScripts, ['/extensions/ComfyUI-Prompt-IDE/prompt-ide.js'])
  const info = (await request('/object_info/PromptIDE')).PromptIDE
  assert.deepEqual(Object.keys(info.input.required), ['positive', 'negative'])
  assert.deepEqual(info.output, ['STRING', 'STRING'])
  assert.ok(Object.values(info.input.required).every(([, options]) => options.dynamicPrompts === false))

  const context = await browser.newContext()
  await context.route('**/extensions', async route => {
    const response = await route.fetch()
    const scripts = (await response.json()).filter(path =>
      path.startsWith('/extensions/core/') || path.includes('/ComfyUI-Prompt-IDE/'))
    await route.fulfill({ response, json: scripts })
  })
  const page = await context.newPage()
  page.on('pageerror', error => {
    activeErrors.push(String(error))
    console.error(error)
  })
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 90000 })
  await page.waitForFunction(() => window.comfyAPI?.app?.app?.canvas && window.LiteGraph)
  const initial = await page.evaluate(async ({ positiveA, negativeA }) => {
    const { app } = await import('/scripts/app.js')
    const graph = app.rootGraph
    graph.clear()
    const prompt = window.LiteGraph.createNode('PromptIDE')
    const image = window.LiteGraph.createNode('EmptyImage')
    const save = window.LiteGraph.createNode('SaveImage')
    prompt.widgets.find(widget => widget.name === 'positive').value = positiveA
    prompt.widgets.find(widget => widget.name === 'negative').value = negativeA
    for (const name of ['width', 'height']) image.widgets.find(widget => widget.name === name).value = 64
    graph.add(prompt)
    graph.add(image)
    graph.add(save)
    image.connectSlots(image.outputs[0], save, save.inputs.find(slot => slot.name === 'images'))
    prompt.connectSlots(prompt.outputs[0], save, save.inputs.find(slot => slot.name === 'filename_prefix'))
    const data = await app.graphToPrompt()
    return { promptNodeId: String(prompt.id), saveNodeId: String(save.id), ...data }
  }, { positiveA, negativeA })
  assert.deepEqual(initial.output[initial.promptNodeId].inputs, { positive: positiveA, negative: negativeA })
  const serialized = initial.workflow.nodes.find(node => String(node.id) === initial.promptNodeId)
  const firstFreeze = JSON.parse(serialized.widgets_values_named.document_json)
  assert.equal(firstFreeze.positive, positiveA)

  const editor = await openEditor(page)
  const responseA = waitForPrompt(page)
  await page.evaluate(() => window.comfyAPI.app.app.queuePrompt(0, 1))
  const idA = await promptId(await responseA)

  await replacePrompt(page, editor, positiveB, negativeB)
  // Simulate the browser losing its receipt after ComfyUI has accepted the run.
  let dropped = 0
  await page.route('**/prompt-ide/runs/*/submission', async route => {
    dropped += 1
    await route.abort()
  })
  const responseB = waitForPrompt(page)
  await editor.getByRole('textbox', { name: '作品名称' }).press('Control+Enter')
  const idB = await promptId(await responseB)
  const workflow = await page.evaluate(async () => (await window.comfyAPI.app.app.graphToPrompt()).workflow)
  await page.close()

  const resumed = await context.newPage()
  resumed.on('pageerror', error => activeErrors.push(String(error)))
  await resumed.goto(origin, { waitUntil: 'domcontentloaded', timeout: 90000 })
  await resumed.waitForFunction(() => window.comfyAPI?.app?.app?.canvas && window.LiteGraph)
  await resumed.evaluate(async workflow => window.comfyAPI.app.app.loadGraphData(workflow), workflow)
  const reopenedEditor = await openEditor(resumed)
  const [runA, runB] = await waitForRuns([idA, idB])
  assert.equal(runA.documents[0].freeze.freezeId, firstFreeze.freezeId)
  assert.equal(runB.documents[0].freeze.positive, positiveB)
  assert.equal(runB.documents[0].freeze.negative, negativeB)
  assert.deepEqual(runA.actualPrompt[initial.promptNodeId].inputs, { positive: positiveA, negative: negativeA })
  assert.deepEqual(runB.actualPrompt[initial.promptNodeId].inputs, { positive: positiveB, negative: negativeB })
  assert.ok(runA.outputs.length && runB.outputs.length)
  assert.ok([...runA.outputs, ...runB.outputs].every(output => !output.cached))

  await reopenedEditor.getByRole('textbox', { name: '作品名称' }).fill('历史验证 · 重命名')
  await reopenedEditor.getByRole('textbox', { name: '作品名称' }).press('Tab')
  const responseC = waitForPrompt(resumed)
  await reopenedEditor.getByRole('button', { name: '生成', exact: true }).click()
  const idC = await promptId(await responseC)
  const [runC] = await waitForRuns([idC])
  assert.equal(runC.documents[0].freeze.document.title, '历史验证 · 重命名')
  assert.notEqual(runC.documents[0].freeze.freezeId, runB.documents[0].freeze.freezeId)
  assert.deepEqual(runC.actualPrompt, runB.actualPrompt)
  assert.ok(runC.outputs.length)
  if (flags.includes('--require-cache')) {
    assert.ok(runC.outputs.some(output => output.cached && runB.outputs.some(previous =>
      previous.filename === output.filename && previous.subfolder === output.subfolder
    )), JSON.stringify(runC.outputs))
  }
  const recovery = flags.includes('--editor-recovery')
    ? await verifyEditorRecovery(resumed, reopenedEditor, initial.promptNodeId, runA)
    : undefined

  const result = {
    extensionScripts, workflowId: initial.workflow.id, droppedAcknowledgements: dropped,
    runs: [runA, runB, runC].map(run => ({
      submissionId: run.submissionId, promptId: run.promptId, state: run.state,
      title: run.documents[0].freeze.document.title, positive: run.documents[0].freeze.positive,
      negative: run.documents[0].freeze.negative, freezeId: run.documents[0].freeze.freezeId,
      outputs: run.outputs,
    })),
    recovery,
    pageErrors: activeErrors,
  }
  assert.deepEqual(activeErrors, [])
  const output = new URL(recovery ? '../docs/validation/editor-recovery-runtime.json' : '../docs/validation/history-runtime.json', import.meta.url)
  await mkdir(new URL('.', output), { recursive: true })
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  console.log(`Verified generation history: ${fileURLToPath(output)}`)
} finally {
  await browser.close()
}
