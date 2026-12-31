import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'

test('独立复核只能证明指定交付收到的版本，改回同名也不继承旧证明', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  for (const name of ['甲', '乙']) await request('/agents', { name, provider: 'lab', model: 'scout', role: '核查' })
  await request('/tasks', { goal: '核对导出样本', criteria: '格式 CSV\n保留列名' })
  const task = async (): Promise<Task> => (await request('/tasks'))[0]
  const deliver = async (requestId: string) => {
    const run = await request('/tasks/1/runs', { agentId: 1, requestId })
    return waitRun(app, run.id, r => r.status === 'succeeded')
  }
  const review = async (runId: string) => {
    const mail = await request('/mail', { requestId: crypto.randomUUID(), agentId: 2, question: '核对现行工作 task_search 核对导出样本' })
    await request(`/mail/${mail.id}/wake`, {})
    await t.waitFor(async () => assert.equal((await request('/mail'))[0].status, 'succeeded'))
    const path = `/mail/${mail.id}/work/1`
    const { stamp } = await request(path)
    const { runs: [id] } = await request(path, { agentId: 2, stamp, command: {
      action: 'review', agentId: 2, presetId: null, text: '逐条核实', runId, revision: null,
    } })
    return t.waitFor(async () => {
      const r = (await task()).reviews.find(r => r.id === id)!
      assert.equal(r.status, 'succeeded')
      return r.output
    })
  }
  const old = await deliver('old')
  const result = await review(old.id)
  const item = (await task()).requirements![1]
  assert.equal(item.proof?.quote, '第 17 行导出为 CSV', result)
  assert.equal(item.receipt, old.id)
  assert.equal(item.proof?.runId, old.id)
  for (const text of ['格式 JSON', '格式 CSV']) {
    await request('/tasks/1/requirements', { key: '1:1', decision: (await task()).requirements![1].decision, text })
  }
  assert.match(await review(old.id), /未获得此版要求/)
  const current = (await task()).requirements![1]
  assert.equal(current.receipt, undefined)
  assert.equal(current.proof, undefined)
  assert.equal(current.previous?.runId, old.id)
  const sent = calls(app.dir).at(-1)!.input
  assert.match(sent, /验收要求：格式 CSV\n保留列名/)
  assert.ok(sent.includes(`"decision":${current.decision}`))
  assert.match(sent, /待核对/)
  const renewed = await deliver('renewed')
  await review(renewed.id)
  const other = await deliver('other')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 830 } })
  page.setDefaultTimeout(5000)
  const requirements = page.getByRole('region', { name: '要求与验收' })
  const row = requirements.getByRole('listitem').filter({ hasText: '格式 CSV' })
  const open = async (id: string) => {
    await page.goto(`${app.url}/#desk/1/${id}`)
    await page.waitForFunction(id => document.querySelector<HTMLSelectElement>('[aria-label="切换执行记录"]')?.value === id, id)
    assert.equal(await page.getByRole('region', { name: '本次交付核对' }).count(), 0)
    assert.equal(await requirements.getByRole('listitem').count(), 3)
    assert.equal(await row.getByRole('button', { name: '格式 CSV', exact: true }).count(), 1)
    await row.locator('.req-status').click()
    return row.innerText()
  }
  const prior = await open(old.id)
  assert.match(prior, /未确认收到[\s\S]*已记录.*待核对/)
  assert.match(prior, /旧版依据.*第 17 行导出为 CSV/)
  assert.doesNotMatch(prior, /成果已证明/)
  await row.getByRole('button', { name: '格式 CSV', exact: true }).click()
  assert.match(await row.innerText(), /格式 CSV → 格式 JSON[\s\S]*格式 JSON → 格式 CSV/)
  await page.setViewportSize({ width: 1360, height: 820 })
  const pending = await open(other.id)
  assert.match(pending, /执行已获得 · 待核对/)
  assert.doesNotMatch(pending, /第 17 行导出为 CSV|成果已证明/)
  const verified = await open(renewed.id)
  assert.match(verified, /成果已证明/)
  assert.match(verified, /乙.*比对样本行与导出格式.*第 17 行导出为 CSV/)
  assert.match(await requirements.getByRole('listitem').filter({ hasText: '保留列名' }).innerText(), /待核对/)
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('验收任务')
  const dialog = page.getByRole('dialog')
  const summary = await dialog.getByRole('region', { name: '本次交付核对' }).innerText()
  assert.match(summary, /格式 CSV · 成果已证明/)
  assert.match(summary, /乙.*比对样本行与导出格式.*第 17 行导出为 CSV/)
  assert.match(summary, /保留列名 · 执行已获得 · 待核对/)
  await click('确认验收')
  await dialog.waitFor({ state: 'hidden' })
  const [record] = (await task()).acceptances
  assert.equal(record.runId, renewed.id)
  await request('/tasks/1/after-accept', { action: 'reopen', acceptanceId: record.id, requestId: 'open' })
  await request('/tasks/1/requirements', { key: '1:1', decision: current.decision, text: '格式 XML' })
  await page.reload()
  await page.locator('.acceptance-history summary').click()
  const archived = await page.getByRole('region', { name: '验收时核对' }).innerText()
  assert.match(archived, /格式 CSV · 成果已证明/)
  assert.doesNotMatch(archived, /格式 XML/)
  assert.deepEqual((await task()).acceptances, [record])
})

test('验收提交途中决定变化，不能把没展示过的版本写成人的验收依据', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  await request('/agents', { name: '甲', provider: 'lab', model: 'scout', role: '核查' })
  await request('/tasks', { goal: '核对导出样本', criteria: '格式 CSV' })
  const run = await request('/tasks/1/runs', { agentId: 1, requestId: 'sample' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(`${app.url}/#desk/1`)
  await page.getByRole('button', { name: '验收任务' }).click()
  await page.route('**/api/tasks/1/accept', async route => {
    await request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '格式 XML' })
    await route.continue()
  })
  const pending = page.waitForResponse(r => r.url().endsWith('/accept'))
  await page.getByRole('button', { name: '确认验收' }).click()
  assert.equal((await pending).status(), 409)
  assert.deepEqual((await request('/tasks'))[0].acceptances, [])
})
