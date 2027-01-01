import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { calls, launch, prepare, waitRun } from './fixture.ts'

for (const width of [1360, 390]) test(`我只为正片选版，负责人核对后可从指定版继续 · ${width}`, { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  await prepare(app)
  await request('/tasks', { goal: '春日短片' })
  for (const goal of ['开场样片', '履约演练：制作正片']) await request('/tasks/1/children', { goal })
  await request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  await request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1, step: '正片', action: '按所选版本做开场', inputs: [{ source: 2, kind: 'selection' }] })
  for (const requestId of ['A','B']) {
    const { id } = await request('/tasks/2/runs', { requestId, agentId: 1 })
    await waitRun(app, id, r => r.status === 'succeeded')
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 850 } })
  page.setDefaultTimeout(6500)
  const shot = async (name: string) => {
    if (process.env.COMPLETION_SHOTS) await page.screenshot({ path: join(process.env.COMPLETION_SHOTS, `${width}-${name}.png`) })
  }
  page.on('pageerror', e => t.diagnostic(e.message))
  try {
    await page.goto(app.url)
    const link = page.getByRole('link', { name: /为「正片」选版/ })
    await link.waitFor()
    assert.doesNotMatch(await page.locator('body').innerText(), /待复核|待核验交付/)
    await shot('today')
    await link.click()
    const pick = page.getByRole('button', { name: '选第 1 次用于正片' })
    await pick.scrollIntoViewIfNeeded()
    await shot('pick')
    assert.equal(calls(app.dir).length, 2)
    await pick.click()
    const more = page.getByRole('button', { name: '从选定版继续' })
    await more.waitFor()
    await more.scrollIntoViewIfNeeded()
    await shot('done')
    await more.click()
    await page.getByLabel('新要求').fill('再核对开场')
    await page.getByRole('button', { name: '交给负责人继续' }).click()
    await page.waitForFunction(() => location.hash.startsWith('#desk/3/'))
    const state = (await request('/tasks')).find((task: {id: number}) => task.id === 3)
    assert.equal(state.runs.length, 2)
    assert.equal(state.runs[0].sourceRunId, state.runs[1].id)
    await waitRun(app, state.runs[0].id, r => r.status === 'succeeded')
    await page.goto(app.url)
    await page.getByText('近期完成').first().waitFor()
    await shot('returned')
  } catch (error) { await shot('failed'); throw error }
})
