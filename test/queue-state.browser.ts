import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { continuousFixture } from './continuous-fixture.ts'

async function capture(page: Page, name: string) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const dir = process.env.SB_EVIDENCE
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: `${dir}/${name}-${page.viewportSize()!.width}.png` })
}

for (const width of [1360, 390]) test(`模型来源排队的私信刷新后仍可停止，不重复唤醒 · ${width}`, { timeout: 30000 }, async t => {
  const app = await continuousFixture()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 844 } })
  page.setDefaultTimeout(5000)
  const { id } = await app.request('/mail', { agentId: 1, question: '请展开说明报价差异', requestId: 'price' })
  await app.request(`/mail/${id}/wake`, {})
  // Only vary the read contract. Wake, reload and stop still reach the temporary workbench.
  let waiting = true
  await page.route('**/api/mail', async route => {
    const response = await route.fetch()
    const letters = await response.json()
    Object.assign(letters[0], { modelQueued: waiting, investment: { account: '报价咨询', reason: '核对价格', urgency: 'unblock' } })
    await route.fulfill({ response, json: letters })
  })
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posts.push(new URL(r.url()).pathname) })
  await page.goto(`${app.url}/#mail/${id}`)
  const stop = page.getByRole('button', { name: '停止回复', exact: true })
  await stop.waitFor()
  await page.reload()
  await stop.waitFor()
  await capture(page, 'mail-wait')
  const body = page.locator('body')
  assert.match(await body.innerText(), /排队中.*模型来源/)
  assert.match(await body.innerText(), /报价咨询.*核对价格/s)
  assert.doesNotMatch(await body.innerText(), /正在回复|已发送|继续发送|执行中|重新发送/)
  waiting = false
  await page.locator('.mail-turn').getByText('正在回复', { exact: true }).waitFor()
  waiting = true
  await page.locator('.mail-turn').getByText(/排队中.*模型来源/).waitFor()
  await stop.click()
  await page.locator('.mail-turn').getByText('回复已停止').waitFor()
  assert.deepEqual(posts, [`/api/mail/${id}/stop`])
  assert.equal((await app.request('/mail'))[0].status, 'stopped')
})
