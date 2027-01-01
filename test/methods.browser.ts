import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { registerMethods } from '../src/method-catalog.ts'
import { launch, prepare, waitRun } from './fixture.ts'

function catalog(dir: string, version: string, proofVersion = version) {
  const root = join(dir, 'export-guide')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'SKILL.md'), '---\nname: export-guide\ndescription: 核对导出\ndisable-model-invocation: true\n---\n按需阅读 check.md 或 review.md。')
  writeFileSync(join(root, 'check.md'), '用脚本核对导出行号。')
  writeFileSync(join(root, 'review.md'), '对照原件检查行序。')
  return registerMethods(dir, [
    { kind: 'directory', root, entry: 'SKILL.md', source: 'studio/export', version,
      requirements: { 'check.md': { dependencies: { bun: '1.3.5' } }, 'review.md': {} } },
    { kind: 'single', source: 'studio/proof', version: proofVersion,
      markdown: '---\nname: proof\ndescription: 校对\n---\n核对标题。' },
  ])
}

const upstream = '3a2a029e85174b4feb2d1dfb17bdf700026d6b57a9f423e1bba366fe6d77a932'
const books = 'skills/pstack-poteto-mode/playbooks'

function longCatalog(dir: string, duplicate = false) {
  const root = join(dir, 'bundle')
  const entry = 'skills/pstack-poteto-mode/SKILL.md'
  const requirements = {
    [`${books}/bug-fix.md`]: { roles: { reviewer: 'independent-proof', ...(duplicate && { factCheck: 'cross-b' }) } },
    [`${books}/opening-a-pr.md`]: { dependencies: { bun: '1.3.5', childTmp: 'verified' } },
    ...(duplicate && { 'other/playbooks/bug-fix.md': { dependencies: { childTmp: 'vendor-check' }, roles: { reviewer: 'local-b' } } }),
  }
  for (const book of Object.keys(requirements)) {
    mkdirSync(dirname(join(root, book)), { recursive: true })
    writeFileSync(join(root, book), '核对要求。')
  }
  writeFileSync(join(root, entry), '---\nname: pstack-poteto-mode\ndescription: 核对方法\ndisable-model-invocation: true\n---\n查阅手册。')
  return registerMethods(dir, [{ kind: 'directory', root, entry, source: 'pstack/skills + frozen commander', version: upstream, requirements }])[0]
}

async function capture(page: Page, step: string) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.METHOD_SHOTS) await page.screenshot({ path: join(process.env.METHOD_SHOTS, `${step}-${page.viewportSize()!.width}.png`) })
}

async function open(t: TestContext, width: number) {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const height = width === 320 ? 480 : width === 390 ? 844 : 900
  const page = await browser.newPage({ viewport: { width, height }, isMobile: width < 500, hasTouch: width < 500 })
  page.setDefaultTimeout(4500)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  return { app, page, button }
}

for (const width of [390, 1360, 320]) test(`长版本和多手册缺口不挡委派 · ${width}`, { timeout: 25000 }, async t => {
  const { app, page, button } = await open(t, width)
  const guide = longCatalog(app.dir)
  const { projectId, agentId } = await prepare(app)
  const { id } = await app.request('/tasks', { projectId, goal: '仅计时：使用 read 只读本次指定方法入口旁的 worker.md，禁止修改文件。' })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('安排工作').click()
  const dialog = page.getByRole('dialog')
  const executor = dialog.getByLabel('执行者', { exact: true })
  const close = button('关闭')
  const submit = button('委派工作')
  await executor.selectOption(String(agentId))
  await dialog.getByLabel('本次专业方法（可选）').selectOption(guide.revision)
  const summary = dialog.getByRole('status').filter({ hasText: 'bug-fix.md' })
  function unobstructed(el: Element) {
    const r = el.getBoundingClientRect()
    return [r.top + 4, r.bottom - 4].every(y => el.contains(document.elementFromPoint(r.x + r.width / 2, y)))
  }
  if (width !== 320) {
    for (const control of [close, executor, submit, summary]) {
      assert.ok(await control.evaluate(unobstructed), `首屏应可见 ${await control.getAttribute('aria-label') ?? await control.innerText()}`)
    }
  }
  const text = await summary.innerText()
  assert.match(text, /2 份手册受阻/)
  assert.match(text, /bug-fix.md.*复核.*reviewer/)
  assert.match(text, /opening-a-pr.md.*bun 1.3.5.*childTmp verified/)
  assert.equal(text.match(/opening-a-pr.md/g)?.length, 1)
  assert.ok(text.includes(upstream.slice(0, 8)) && text.includes(guide.revision.slice(0, 8)))
  assert.doesNotMatch(text, /[a-f0-9]{64}|子进程临时目录|independent-proof|其余.*可用/)
  await summary.getByText(/2 份手册受阻/).click()
  const details = await summary.innerText()
  assert.ok(details.includes(`${books}/opening-a-pr.md`))
  assert.match(details, /reviewer independent-proof（未核实）/)
  assert.match(details, /childTmp verified（未核实）/)
  await summary.getByText(/来源 .*3a2a029e/).click()
  const expanded = await summary.innerText()
  assert.ok(expanded.includes(upstream) && expanded.includes(guide.revision))
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await dialog.evaluate(el => { el.scrollTop = el.scrollHeight })
  assert.ok(await submit.evaluate(unobstructed))
  await dialog.evaluate(el => { el.scrollTop = 0 })
  assert.ok(await close.evaluate(unobstructed))
  await close.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual((await app.request('/tasks'))[0].runs, [])
})

test('同名手册按目录区分，供应方的其他要求保留原文', { timeout: 20000 }, async t => {
  const { app, page } = await open(t, 390)
  longCatalog(app.dir, true)
  await page.goto(`${app.url}/#capabilities/skills`)
  const region = page.getByRole('region', { name: '专业方法' })
  await region.getByText(/pstack-poteto-mode.*完整包/).waitFor()
  const summary = await region.innerText()
  assert.match(summary, /3 份手册受阻/)
  assert.match(summary, /pstack-poteto-mode\/playbooks\/bug-fix.md/)
  assert.match(summary, /other\/playbooks\/bug-fix.md.*复核模型 reviewer/)
  assert.match(summary, /factCheck cross-b/)
  await capture(page, 'same-name-summary')
  await region.getByText(/3 份手册受阻/).click()
  const details = await region.innerText()
  assert.ok(details.includes(`${books}/bug-fix.md`))
  assert.match(details, /childTmp vendor-check/)
  assert.match(details, /复核模型.*reviewer local-b（未核实）/)
  assert.match(details, /复核模型.*reviewer independent-proof/)
  assert.match(details, /角色模型 factCheck cross-b（未核实）/)
  assert.match(details, /依赖 childTmp verified/)
  assert.doesNotMatch(details, /子进程临时目录/)
  assert.ok(!details.includes(app.dir))
  await region.evaluate(el => el.scrollIntoView({ block: 'center' }))
  await capture(page, 'same-name')
})

test('目录只带 blockers 时照常列出全部未核实条件', { timeout: 20000 }, async t => {
  const { app, page } = await open(t, 390)
  longCatalog(app.dir)
  await page.route('**/api/methods', async route => {
    const response = await route.fetch()
    const [method] = await response.json()
    delete method.handbookGaps
    await route.fulfill({ response, json: [method] })
  })
  await page.goto(`${app.url}/#capabilities/skills`)
  const region = page.getByRole('region', { name: '专业方法' })
  await region.getByText(/pstack-poteto-mode.*完整包/).waitFor()
  const text = await region.innerText()
  assert.match(text, /bug-fix.md.*reviewer independent-proof（未核实）/)
  assert.match(text, /opening-a-pr.md.*bun 1.3.5（未核实）/)
  assert.match(text, /opening-a-pr.md.*childTmp verified（未核实）/)
})

for (const width of [390, 1360]) test(`目录和委派区分脚本缺失、无执行位和沙盒限制 · ${width}`, { timeout: 20000 }, async t => {
  const { app, page, button } = await open(t, width)
  const root = join(app.dir, 'script-guide')
  mkdirSync(root)
  writeFileSync(join(root, 'SKILL.md'), '---\nname: script-guide\ndescription: 核对脚本\n---\n按需查阅手册。')
  const requirements = {
    'audit.md': { executables: ['audit.sh'] },
    'draft.md': { executables: ['draft.sh'] },
    'export.md': { executables: ['export.sh'] },
    'read.md': { files: ['export.sh'] },
  }
  for (const book of Object.keys(requirements)) writeFileSync(join(root, book), '核对订单。')
  writeFileSync(join(root, 'draft.sh'), '#!/bin/sh\nexit 42\n', { mode: 0o644 })
  writeFileSync(join(root, 'export.sh'), '#!/bin/sh\nexit 42\n', { mode: 0o755 })
  const [guide] = registerMethods(app.dir, [{ kind: 'directory', root, entry: 'SKILL.md', source: 'studio/check', version: 'v1', requirements }])
  await page.goto(`${app.url}/#capabilities/skills`)
  const catalog = page.getByRole('region', { name: '专业方法' })
  await catalog.getByText(/script-guide.*完整包/).waitFor()
  await capture(page, 'script-catalog')
  const text = await catalog.innerText()
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核对数据', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '只读核对导出条件', agentId })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('安排工作').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('本次专业方法（可选）').selectOption(guide.revision)
  await capture(page, 'script-picker')
  for (const view of [text, await dialog.innerText()]) {
    assert.match(view, /3 份手册受阻/)
    assert.match(view, /audit.md.*缺少脚本 audit.sh/)
    assert.match(view, /draft.md.*draft.sh.*无执行位/)
    assert.match(view, /export.md.*export.sh.*已封存.*Pi 沙盒.*直接运行/)
    assert.doesNotMatch(view, /read.md|其余.*可用/)
  }
  await dialog.getByText(/3 份手册受阻/).click()
  assert.doesNotMatch(await dialog.innerText(), /（未核实）/)
  assert.ok(await button('委派工作').isEnabled())
  await button('取消').click()
})

for (const width of [390, 1360]) test(`在技能页核对方法修订和各手册缺口 · ${width}`, { timeout: 30000 }, async t => {
  const { app, page, button } = await open(t, width)
  const [guide, proof] = catalog(app.dir, 'v1')
  await page.goto(`${app.url}/#capabilities`)
  await button('技能').click()
  const methods = page.getByRole('region', { name: '专业方法' })
  await methods.getByText(/check.md.*bun 1.3.5/).waitFor()
  const text = await methods.innerText()
  assert.match(text, /export-guide.*完整包.*仅手动/s)
  assert.match(text, /手册缺口：check.md.*bun 1.3.5（未核实）/)
  assert.doesNotMatch(text, /实际 不可用|其余.*可用/)
  assert.match(text, /proof.*仅单文件/s)
  for (const method of [guide, proof]) {
    assert.ok(text.includes(method.source))
    assert.ok(text.includes(method.revision.slice(0, 8)))
  }
  assert.ok(!text.includes(app.dir))
  await capture(page, 'capabilities-methods')
})

for (const width of [390, 1360]) test(`技能页指出扫描正文和同名旧技能的缺口 · ${width}`, { timeout: 20000 }, async t => {
  const { app, page, button } = await open(t, width)
  catalog(app.dir, 'v1')
  for (const [name, source] of [['export-guide', '文件'], ['review', '本机 Pi']]) {
    const { revision } = await app.request('/capabilities')
    await app.request('/capabilities', { section: 'skills', action: 'add', enabled: true, revision, source,
      markdown: `---\nname: ${name}\ndescription: 复核\n---\n检查原件。` })
  }
  await page.goto(`${app.url}/#capabilities/skills`)
  await page.getByText(/已有同名专业方法/).waitFor()
  await page.getByText(/仅有扫描正文/).scrollIntoViewIfNeeded()
  await capture(page, 'method-legacy')
  await button('内置工具').click()
  await page.getByText(/按场景自动装配/).click()
  await page.getByText('load_skill').waitFor()
  await page.getByText(/跳过扫描正文/).waitFor()
  assert.equal(await page.getByText(/2 项技能可加载/).count(), 0)
})

for (const width of [390, 1360]) test(`委派时引用不代选，有手册受阻仍可选整包 · ${width}`, { timeout: 30000 }, async t => {
  const { app, page, button } = await open(t, width)
  const [guide] = catalog(app.dir, 'v1')
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核对数据', provider: 'lab', model: 'scout' })
  const goal = '核对筛选后的导出行序'
  const { id } = await app.request('/tasks', { goal, context: '原文引用：/skill:export-guide' })
  const executor = page.getByLabel('执行者', { exact: true })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('安排工作').click()
  const dialog = page.getByRole('dialog')
  const picker = dialog.getByRole('combobox', { name: '本次专业方法（可选）' })
  assert.equal(await picker.inputValue(), '')
  const option = picker.getByRole('option', { name: /export-guide.*完整包.*仅手动/ })
  await option.waitFor({ state: 'attached' })
  assert.ok(await option.isEnabled())
  await executor.selectOption(String(agentId))
  await picker.selectOption({ label: await option.innerText() })
  await dialog.getByText(/check.md.*bun 1.3.5/).waitFor()
  const selection = await dialog.getByRole('status').filter({ hasText: 'check.md' }).innerText()
  assert.match(selection, /手册缺口：check.md.*bun 1.3.5（未核实）/)
  assert.doesNotMatch(selection, /实际 不可用|其余.*可用/)
  assert.ok(selection.includes(guide.source))
  assert.ok(selection.includes(guide.revision.slice(0, 8)))
  assert.ok(await button('委派工作').isEnabled())
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  for (const name of ['取消', '委派工作']) assert.ok(await button(name).evaluate(el => {
    const box = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  }))
  await capture(page, 'method-picker')
  await button('取消').click()
  await button('安排工作').click()
  await option.waitFor({ state: 'attached' })
  assert.equal(await picker.inputValue(), '')

  let posts = 0
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith(`/api/tasks/${id}/runs`)) posts++ })
  await executor.selectOption(String(agentId))
  const submit = async (action: string) => {
    const sent = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${id}/runs`) && r.request().method() === 'POST')
    await button(action).click()
    const response = await sent
    return { response, body: response.request().postDataJSON() }
  }
  await picker.selectOption({ label: await option.innerText() })
  const [updated] = catalog(app.dir, 'v2')
  const stale = await submit('委派工作')
  assert.deepEqual(stale.body.method, { name: guide.name, revision: guide.revision })
  assert.ok(!stale.response.ok())
  const alert = dialog.getByRole('alert').filter({ hasText: /修订.*重新选择/ })
  assert.doesNotMatch(await alert.innerText(), /Error:/)
  await capture(page, 'method-stale')
  await button('委派工作').focus()
  await page.keyboard.press('Enter')
  await alert.waitFor()
  assert.equal(posts, 1, '回车不能重发过期修订')
  assert.ok(await button('委派工作').isDisabled())
  assert.ok(await picker.getByRole('option', { name: /export-guide.*失效/ }).isDisabled())
  await dialog.locator('form').evaluate(form => (form as HTMLFormElement).requestSubmit())
  await alert.waitFor()
  assert.equal(posts, 1, '表单提交不能重发过期修订')
  const reload = page.waitForResponse(r => r.url().endsWith('/api/methods') && r.request().method() === 'GET')
  await button('刷新方法列表').press('Enter')
  assert.ok((await reload).ok())
  await option.waitFor({ state: 'attached' })
  assert.equal(await picker.inputValue(), '')
  assert.equal(await executor.inputValue(), String(agentId))
  assert.ok(await dialog.getByText(goal, { exact: true }).isVisible())
  assert.equal(await alert.count(), 0)
  assert.equal(posts, 1)
  assert.deepEqual((await app.request('/tasks'))[0].runs, [])
  const cleared = dialog.getByRole('status').filter({ hasText: /已刷新.*export-guide.*已清空/ })
  assert.match(await cleared.innerText(), /重新选择.*不指定.*委派/)
  assert.ok(await button('委派工作').isEnabled())
  await capture(page, 'method-refreshed')
  await picker.selectOption({ label: await option.innerText() })
  assert.equal(await cleared.count(), 0)
  assert.equal(posts, 1)
  const selected = await submit('委派工作')
  assert.deepEqual(selected.body.method, { name: updated.name, revision: updated.revision })
  assert.notEqual(selected.body.requestId, stale.body.requestId)
  assert.equal(selected.response.status(), 201)
  const { id: runId } = await selected.response.json()
  await dialog.waitFor({ state: 'hidden' })
  catalog(app.dir, 'v3')
  await waitRun(app, runId, run => run.status !== 'running')
  await page.reload()
  const record = page.getByText(/本次选定.*export-guide/)
  await record.scrollIntoViewIfNeeded()
  assert.ok((await record.innerText()).includes(updated.revision.slice(0, 8)))
  assert.doesNotMatch(await record.innerText(), /已调用|已执行|已展开|已读取/)
  await capture(page, 'method-selected')

  await button('要求补充').click()
  const quote = '/skill:export-guide 只是引用，核对第二行。'
  await dialog.getByLabel('补充要求').pressSequentially(quote, { delay: 20 })
  assert.equal(await picker.count(), 0)
  await capture(page, 'method-quote')
  const follow = await submit('提交补充')
  assert.ok(!('method' in follow.body))
  assert.equal(follow.body.question, quote)
  assert.equal(follow.response.status(), 201)
  const { id: followId } = await follow.response.json()
  await dialog.waitFor({ state: 'hidden' })
  await waitRun(app, followId, run => run.status !== 'running')
  await page.reload()
  const history = page.getByRole('combobox', { name: '切换执行记录' })
  assert.equal(await history.inputValue(), followId)
  await history.scrollIntoViewIfNeeded()
  assert.equal(await record.count(), 0)
  await capture(page, 'method-continue')
  await history.selectOption(runId)
  await record.waitFor()
  assert.ok((await record.innerText()).includes(updated.revision.slice(0, 8)))
})

for (const { failure, message, stub } of [
  { failure: '换版改文案', message: '请重新挑选版本' },
  { failure: '普通冲突', message: '方法 export-guide 修订已变化，请刷新后重新选择', stub: { status: 409 } },
  { failure: '未知错误', message: '当前没有方法 export-guide', stub: { status: 500, headers: { 'X-Switchboard-Error-Code': 'UNKNOWN' } } },
]) test(`委派按错误码识别失效修订 · ${failure}`, { timeout: 20000 }, async t => {
  const { app, page, button } = await open(t, 390)
  const [guide] = catalog(app.dir, 'v1')
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核对数据', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '核对导出行序', agentId })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('安排工作').click()
  await page.getByLabel('本次专业方法（可选）').selectOption(guide.revision)
  if (!stub) catalog(app.dir, 'v2')
  const endpoint = `${app.url}/api/tasks/${id}/runs`
  const posts: object[] = []
  page.on('request', r => { if (r.method() === 'POST' && r.url() === endpoint) posts.push(r.postDataJSON()) })
  await page.route(endpoint, async route => {
    const original = stub ?? { response: await route.fetch() }
    await route.fulfill({ ...original, body: message })
  }, { times: 1 })
  const submit = button('委派工作')
  await submit.click()
  const alert = page.getByRole('dialog').getByRole('alert').filter({ hasText: message })
  await alert.waitFor()
  if (!stub) {
    await submit.focus()
    await page.keyboard.press('Enter')
    await button('刷新方法列表').waitFor()
    assert.equal(posts.length, 1, '文案变化后回车不能重发过期修订')
    assert.ok(await submit.isDisabled())
    assert.deepEqual((await app.request('/tasks'))[0].runs, [])
  } else {
    assert.ok(await submit.isEnabled())
    const retry = page.waitForResponse(endpoint)
    await submit.press('Enter')
    const response = await retry
    assert.equal(response.status(), 201)
    assert.deepEqual(posts[1], posts[0])
    await waitRun(app, (await response.json()).id, run => run.status !== 'running')
  }
})

for (const action of ['改选其他方法', '不指定', '刷新为空', '刷新失败']) test(`旧修订失效后${action}仍可委派`, { timeout: 20000 }, async t => {
  const { app, page, button } = await open(t, 390)
  const [guide, proof] = catalog(app.dir, 'v1')
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核对数据', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '核对导出行序', agentId })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('安排工作').click()
  const picker = page.getByLabel('本次专业方法（可选）')
  await picker.selectOption(guide.revision)
  if (action === '刷新为空') registerMethods(app.dir, [])
  else catalog(app.dir, 'v2', 'v1')
  await button('委派工作').click()
  await button('刷新方法列表').waitFor()
  assert.ok(await button('委派工作').isDisabled())
  const other = action === '改选其他方法'
  if (action.startsWith('刷新')) {
    if (action === '刷新失败') await page.route('**/api/methods', route => route.abort())
    await button('刷新方法列表').click()
    await page.getByRole('status').filter({ hasText: /(?:暂无可选方法|刷新失败).*export-guide.*不指定/ }).waitFor()
    await capture(page, action === '刷新失败' ? 'method-offline' : 'method-empty')
  } else {
    await picker.selectOption(other ? proof.revision : '')
    assert.ok(await picker.getByRole('option', { name: /export-guide/ }).isDisabled())
    assert.equal(await page.getByRole('dialog').getByRole('alert').count(), 0)
  }
  const sent = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${id}/runs`))
  await button('委派工作').click()
  const response = await sent
  assert.equal(response.status(), 201)
  const body = response.request().postDataJSON()
  if (other) assert.deepEqual(body.method, { name: proof.name, revision: proof.revision })
  else assert.ok(!('method' in body))
  await waitRun(app, (await response.json()).id, r => r.status !== 'running')
})

for (const state of ['空目录', '目录请求失败', '不指定']) test(`${state}不妨碍普通委派`, { timeout: 20000 }, async t => {
  const { app, page, button } = await open(t, 390)
  if (state !== '空目录') catalog(app.dir, 'v1')
  if (state === '目录请求失败') await page.route('**/api/methods', route => route.abort())
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核对数据', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '解释引用中的 /skill:export-guide', agentId })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('安排工作').click()
  const dialog = page.getByRole('dialog')
  if (state === '目录请求失败') await dialog.getByText(/无法读取方法目录/).waitFor()
  if (state === '不指定') assert.equal(await dialog.getByLabel('本次专业方法（可选）').inputValue(), '')
  const sent = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${id}/runs`))
  await button('委派工作').click()
  const response = await sent
  assert.ok(!('method' in response.request().postDataJSON()))
  assert.equal(response.status(), 201)
  const run = await waitRun(app, (await response.json()).id, r => r.status !== 'running')
  assert.equal(run.method, undefined)
})

for (const width of [390, 1360]) test(`负责人推进选单文件，答复并继续只沿用旧修订 · ${width}`, { timeout: 30000 }, async t => {
  const { app, page, button } = await open(t, width)
  const [, proof] = catalog(app.dir, 'v1')
  const { id: ownerAgentId } = await app.request('/agents', { name: '北辰', role: '核对数据', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '核对导出行序', context: '待决演练={"question":"核对哪一页？"}' })
  await app.request(`/tasks/${id}/team`, { revision: 0, ownerAgentId, participantIds: [] })
  await page.goto(`${app.url}/#desk/${id}`)
  await button('请北辰推进').click()
  const picker = page.getByLabel('本次专业方法（可选）')
  await picker.selectOption({ label: 'proof · 仅单文件' })
  const sent = page.waitForResponse(r => r.url().endsWith(`/api/tasks/${id}/runs`))
  await button('开始推进').click()
  const response = await sent
  assert.deepEqual(response.request().postDataJSON().method, { name: 'proof', revision: proof.revision })
  assert.equal(response.status(), 201)
  await page.getByLabel('答复内容').fill('第二页')
  const [, latest] = catalog(app.dir, 'v2')
  assert.notEqual(proof.revision, latest.revision)
  const answer = page.waitForResponse(r => r.url().endsWith('/answer'))
  await button('答复并继续').click()
  const { id: continued } = await (await answer).json()
  await waitRun(app, continued, r => r.status !== 'running')
  await page.goto(`${app.url}/#desk/${id}/${continued}`)
  await page.reload()
  const record = page.getByText(/沿用修订.*proof/)
  await record.scrollIntoViewIfNeeded()
  assert.ok((await record.innerText()).includes(proof.revision.slice(0, 8)))
  assert.equal(await page.getByText(/本次选定.*proof/).count(), 0)
  await capture(page, 'method-inherited')
})
