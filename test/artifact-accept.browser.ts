import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { assignOwner } from './artifact-fixture.ts'
import { progress } from './delivery-fixture.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

for (const width of [1440, 390, 320]) test(`私聊拒收损坏稿件，恢复后验收并换人继续 · ${width}`, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  await app.request('/tasks', { goal: '分开交回稿件与说明' })
  const { id } = await app.request('/tasks/1/runs', { agentId, requestId: 'write' })
  await waitRun(app, id, run => run.status === 'succeeded')
  const owner = await assignOwner(app)
  await progress(app.request, 1)
  const [letter] = await app.request('/mail')
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const { digest } = db.prepare('SELECT digest FROM artifacts WHERE runId=?').get(id)!
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
  page.setDefaultTimeout(8000)
  const click = async (name: string) => {
    const button = page.getByRole('button', { name, exact: true })
    if (width < 500) await button.tap()
    else await button.click()
  }
  await page.goto(`${app.url}/#mail/${letter.id}`)
  await click('处理工作 #1')
  await page.getByLabel('处理方式').selectOption('accept')
  await page.getByText('核对全文与版本差异').waitFor()
  db.prepare("UPDATE artifacts SET digest='bad' WHERE runId=?").run(id)
  await click('确认验收成果')
  await page.locator('dialog [role=alert]').filter({ hasText: '封存作品' }).waitFor()
  assert.equal(db.prepare('SELECT count(*) n FROM acceptances').get()!.n, 0)
  await page.screenshot({ path: `.scratch/screens/mail-accept-${width}.png` })
  db.prepare('UPDATE artifacts SET digest=? WHERE runId=?').run(digest, id)
  await click('确认验收成果')
  await page.locator('.mail-control [role=status]').filter({ hasText: '已验收' }).waitFor()
  assert.equal(db.prepare('SELECT runId FROM acceptances JOIN acceptance_checks ON acceptanceId=id').get()!.runId, id)
  await page.goto(`${app.url}/#desk/1`)
  await click('继续推进')
  await page.locator('dialog textarea').fill('核实选定稿件')
  const response = page.waitForResponse(r => r.url().endsWith('/after-accept'))
  await click('确认继续推进')
  const next = await waitRun(app, (await (await response).json()).id, run => run.status === 'succeeded')
  assert.equal(next.agentId, owner.id)
  assert.equal(next.sourceRunId, id)
  const { input } = calls(app.dir).at(-1)!
  assert.match(input, /黄昏，雨停了。/)
  assert.match(input, /执行说明：已核对来源。/)
  assert.match(input, /核实选定稿件/)
})
