import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'

// Unpack the base under .scratch/base and build both before running this probe.
const base = await import(new URL('../.scratch/base/test/fixture.ts', import.meta.url).href)
const width = Number(process.env.INQUIRY_WIDTH ?? 1440)
const viewport = { width, height: width === 320 ? 568 : width === 390 ? 844 : 960 }
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const apps: Awaited<ReturnType<typeof launch>>[] = []
try {
  for (const start of [base.launch, launch]) {
    const app: Awaited<ReturnType<typeof launch>> = await start()
    apps.push(app)
    await seed(app)
  }
  for (const cold of [true, false]) for (let round = 0; round < 5; round++) for (const side of round % 2 ? [1, 0] : [0, 1]) {
    const app = apps[side]
    const page = await browser.newPage({ viewport, hasTouch: width <= 390 })
    page.setDefaultTimeout(5000)
    const client = await page.context().newCDPSession(page)
    await client.send('Network.setCacheDisabled', { cacheDisabled: cold })
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
    db.exec('PRAGMA busy_timeout=5000')
    const counts = () => db.prepare(`SELECT (SELECT count(*) FROM runs) runs,(SELECT count(*) FROM acceptances) accepted,
      (SELECT count(*) FROM deliveries) deliveries`).get()
    const before = counts()
    const times: number[] = []
    await page.addInitScript(() => {
      const fetch = window.fetch
      let start = 0
      document.addEventListener('click', e => {
        if ((e.target as HTMLElement).textContent === '发送追问') start = performance.now()
      }, true)
      window.fetch = async (...args) => {
        const response = await fetch(...args)
        if (String(args[0]).endsWith('/inquiry')) {
          const json = response.json.bind(response)
          response.json = async () => {
            const receipt = await json()
            document.body.dataset.receipt = JSON.stringify({ ms: performance.now() - start, receipt, request: JSON.parse(String(args[1]?.body)) })
            return receipt
          }
        }
        return response
      }
    })
    for (let i = 0; i < 20; i++) {
      if (!i || cold) await page.goto(app.url + '/#desk/1/report')
      const click = (name: string) => page.getByRole('button', { name, exact: true }).evaluate(b => (b as HTMLButtonElement).click())
      await click('打开阅览器')
      await page.getByLabel('搜索正文').fill('正文末段保留')
      await click('查找下一节')
      await page.locator('.art-actions[data-section]').waitFor()
      await click('追问这份成果')
      const form = page.getByRole('dialog', { name: '向方乔追问' })
      await form.getByLabel('追问内容').fill('解释末段')
      await form.getByRole('button', { name: '发送追问' }).evaluate(b => (b as HTMLButtonElement).click())
      const { ms, receipt, request } = await page.waitForFunction(() => {
        const value = document.body.dataset.receipt
        if (!value) return
        delete document.body.dataset.receipt
        return JSON.parse(value)
      }).then(h => h.jsonValue())
      assert.deepEqual(await app.request('/tasks/1/inquiry', request), receipt)
      const rows = db.prepare('SELECT * FROM mail WHERE requestId=?').all('inquiry:' + request.requestId)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].id, receipt.id)
      assert.equal(rows[0].runId, 'report')
      if (side) assert.deepEqual(JSON.parse(String(rows[0].anchor)), request.anchor)
      assert.deepEqual(counts(), before)
      times.push(ms)
      if (!cold) await click('收起对话')
    }
    console.log(JSON.stringify({ viewport, cold, round, side, times, p95: times.toSorted((a,b) => a-b)[18], before }))
    db.close()
    await page.close()
  }
} finally {
  await browser.close()
  for (const app of apps) await app.close()
}
