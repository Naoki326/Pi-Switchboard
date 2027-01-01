import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { calls, launch, prepare, waitRun } from './fixture.ts'

for (const width of [1360, 390]) test(`交接后仍可在原处选片，不派发旧安排 · ${width}`, async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const { request } = app
  await request('/tasks', { goal: '春日短片' })
  for (const goal of ['开场样片', '制作正片']) await request('/tasks/1/children', { goal })
  await request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1, step: '正片',
    action: '按所选版本做开场', inputs: [{ source: 2, kind: 'selection' }] })
  const { id } = await request('/tasks/2/runs', { requestId: 'sample', agentId: 1 })
  const sample = await waitRun(app, id, r => r.status === 'succeeded')
  await request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 850 } })
  page.setDefaultTimeout(6000)
  await page.goto(next.url)
  await page.getByRole('link', { name: /为「正片」选版/ }).click()
  const region = page.getByRole('region', { name: '等待与接续' })
  const pick = region.getByRole('button', { name: '选第 1 次执行的交付用于正片', exact: true })
  await pick.waitFor()
  assert.equal(await pick.innerText(), '选这版用于正片')
  assert.match(await region.innerText(), /选定后由现任负责人重新安排/)
  assert.doesNotMatch(await region.innerText(), /自动接续/)
  if (process.env.COMPLETION_SHOTS) await page.screenshot({ path: join(process.env.COMPLETION_SHOTS, `${width}-handoff.png`) })
  await pick.click()
  const selected = region.getByText(`已为「正片」选定第 1 次执行的交付 · ${sample.submission!.id.slice(0, 8)}`, { exact: true })
  await selected.waitFor()
  await page.reload()
  await selected.waitFor()
  assert.equal(calls(next.dir).length, 1)
})
