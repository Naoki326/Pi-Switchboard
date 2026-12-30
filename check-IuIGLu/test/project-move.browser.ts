import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { launch, prepare, waitRun, calls } from './fixture.ts'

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
    assert.deepEqual((await request('/tasks'))[0], { ...before, projectId: target })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  assert.equal(calls(app.dir).length, count)
})
