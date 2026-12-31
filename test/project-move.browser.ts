import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { launch, prepare, waitRun, calls } from './fixture.ts'
import { packages, sample } from './artifact-catalog-fixture.ts'

for (const width of [1360, 320]) test(`工作待答复时从页面移动所属项目，保留草稿与工作现场 ${width}`, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, agentId } = await prepare(app, app.project, 'lead')
  const other = await request('/projects', { path: app.second })
  const scout = await request('/agents', { name: '青禾', role: '复核', provider: 'lab', model: 'scout' })
  const { id } = await request('/tasks', { goal: '调研本地部署' })
  const run = await request(`/tasks/${id}/runs`, { agentId, requestId: 'ask', collaborate: true, consultantIds: [scout.id] })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const [before] = await request('/tasks')
  assert.equal('candidates' in before, false)
  const count = calls(app.dir).length
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: width === 320 ? 640 : 850 }, hasTouch: true })
  page.setDefaultTimeout(12000)
  await page.goto(`${app.url}/#project/none/${id}`)
  const draft = page.getByLabel('答复内容')
  await draft.fill('保留此草稿，不发送')
  const open = page.getByRole('button', { name: '更改所属项目' })
  const modal = page.getByRole('dialog', { name: '更改所属项目' })
  const select = modal.getByLabel('目标项目')
  const confirm = modal.getByRole('button', { name: '确认更改' })
  await open.tap()
  assert.equal(await confirm.isDisabled(), true)
  await select.selectOption(String(projectId))
  await modal.getByRole('button', { name: '取消' }).tap()
  assert.equal((await request('/tasks'))[0].projectId, null)
  for (const target of [projectId, other.id, null]) {
    await open.tap()
    await select.selectOption(String(target ?? ''))
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth))
    await confirm.tap()
    await modal.waitFor({ state: 'hidden' })
    await page.waitForURL(`**/#desk/${id}`)
    assert.equal(await draft.inputValue(), '保留此草稿，不发送')
    const expected = target === null ? before : { ...before, projectId: target, candidates: [] }
    assert.deepEqual((await request('/tasks'))[0], expected)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  assert.equal(calls(app.dir).length, count)
})

test('独立作品验收后重开并移入项目，旧版仍可读，只有新交付能用项目包', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const { projectId, agentId } = await prepare(app)
  const view = sample('target')
  packages(app.project, [view])
  const { id } = await request('/tasks', { goal: '目录隔离回环' })
  const task = `/tasks/${id}`
  async function deliver(requestId: string) {
    const run = await request(task + '/runs', { agentId, requestId })
    await waitRun(app, run.id, r => r.status === 'succeeded')
    return run.id
  }
  const originalId = await deliver('independent')
  const original = `/runs/${originalId}/artifact`
  const before = await request(original)
  assert.equal(before.runId, originalId)
  assert.equal(before.kind, 'snapshot')
  assert.equal(before.catalog, undefined)
  await request(task + '/accept', { runId: before.runId })
  const [accepted] = await request('/tasks')
  await request(task + '/after-accept', { action: 'reopen', acceptanceId: accepted.acceptances[0].id, requestId: 'reopen' })
  await request(task + '/project', { fromProjectId: null, projectId })
  const currentId = await deliver('project')
  const current = `/runs/${currentId}/artifact`
  const catalog = await request(current + '/views')
  assert.equal(catalog.digest, before.digest)
  assert.deepEqual(catalog.matches, [{ projection: 0, ids: ['target'], selected: 'target' }])
  assert.equal((await request(current + '/views/target')).digest, view.pin.digest)
  assert.deepEqual(await request(original), before)
  assert.deepEqual(await request(original + '/views'), { runId: before.runId, digest: before.digest,
    matches: [{ projection: 0, ids: [], selected: null }], views: [] })
  assert.equal((await fetch(app.url + '/api' + original + '/views/target')).status, 404)
  assert.deepEqual(await request(original + '/sections/s?digest=' + before.digest), {
    id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '目录隔离正文' }],
  })

  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
    page.setDefaultTimeout(12000)
    const modules: string[] = []
    page.on('request', r => { if (r.url().includes('/artifact/views/')) modules.push(r.url()) })
    await page.goto(`${app.url}/#desk/${id}/${originalId}`)
    await page.locator('.art-site').getByRole('button', { name: '打开阅览器' }).click()
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const body = reader.locator('[data-block="b"] .art-text')
    const version = reader.getByLabel('正在阅读的版本')
    const target = reader.getByRole('button', { name: 'target', exact: true })
    await body.waitFor()
    assert.equal(await body.textContent(), '目录隔离正文')
    assert.equal(await version.inputValue(), originalId)
    assert.equal(await target.count(), 0)
    await version.selectOption(currentId)
    await target.waitFor()
    await version.selectOption(originalId)
    await target.waitFor({ state: 'detached' })
    await body.waitFor()
    assert.equal(await body.textContent(), '目录隔离正文')
    assert.deepEqual(modules, [])
    await page.close()
  }
})
