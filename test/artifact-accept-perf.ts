import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { seed, report } from './artifact-fixture.ts'
import { launch, calls } from './fixture.ts'
import { contentDigest } from '../src/artifacts/store.ts'

test('B6 验收确认到持久化回执', async t => {
  const base = pathToFileURL(resolve(process.env.AR_BASE!, 'test/fixture.ts')).href
  const baseline = await import(base) as typeof import('./fixture.ts')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  console.log('B6', browser.version(), contentDigest(report))
  const sides = []
  for (const start of [baseline.launch, launch]) {
    const app = await start()
    t.after(app.close)
    await seed(app)
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    t.after(() => db.close())
    db.exec('PRAGMA busy_timeout=5000')
    sides.push({ db, app })
  }
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 960 }, hasTouch: width === 390 })
    page.setDefaultTimeout(4000)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    await page.addInitScript(() => {
      let start = 0
      document.addEventListener('click', event => {
        if ((event.target as Element).closest('button')?.textContent === '确认验收') start = performance.now()
      }, true)
      const parse = Response.prototype.json
      Response.prototype.json = async function () {
        const value = await parse.call(this)
        if (this.url.endsWith('/accept')) Object.assign(window, { receipt: { ms: performance.now() - start, ...value } })
        return value
      }
    })
    for (const cold of [true, false]) {
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: cold })
      for (let round = 1; round <= 5; round++) for (const [index, { db, app }] of sides.entries()) {
        const ms = []
        for (let i = 0; i < 20; i++) {
          // Reset only the temporary service's synthetic task between independent first submissions.
          db.exec('BEGIN IMMEDIATE; DELETE FROM acceptance_checks; DELETE FROM acceptances; UPDATE tasks SET acceptedAt=NULL,acceptedRunId=NULL WHERE id=1; COMMIT')
          const url = app.url + `/?sample=${i}#desk/1/report`
          await page.goto(url, { waitUntil: 'domcontentloaded' })
          await page.waitForFunction(() => !!document.querySelector('.art-entry .art-accept'))
          await page.evaluate(reader => {
            const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.art-entry button'))
            buttons.find(b => b.textContent === (reader ? '打开阅览器' : '验收任务'))!.click()
          }, index === 1)
          if (index) await page.evaluate(() => document.querySelector<HTMLButtonElement>('.art-reader .art-accept')!.click())
          await page.waitForFunction(() => !!document.querySelector('dialog[open] .action button.primary'))
          const request = page.waitForRequest(r => r.url().endsWith('/accept'))
          await page.evaluate(() => document.querySelector<HTMLButtonElement>('dialog .action button.primary')!.click())
          const body = (await request).postDataJSON()
          assert.equal(body.runId, 'report')
          const receipt = await (await page.waitForFunction(() => Reflect.get(window, 'receipt'))).jsonValue()
          assert.equal(receipt.acceptedRunId, 'report')
          assert.ok(receipt.ms > 0)
          ms.push(receipt.ms)
          assert.equal((await app.request('/tasks/1/accept', body)).acceptedAt, receipt.acceptedAt)
          const rows = db.prepare('SELECT runId,acceptedAt FROM acceptances a JOIN acceptance_checks c ON c.acceptanceId=a.id').all()
          assert.equal(rows.length, 1)
          assert.equal(rows[0].runId, 'report')
          assert.equal(rows[0].acceptedAt, receipt.acceptedAt)
          assert.equal(db.prepare('SELECT count(*) n FROM runs').get()!.n, 4)
          assert.equal(db.prepare('SELECT count(*) n FROM mail').get()!.n, 0)
        }
        assert.equal(calls(app.dir).length, 0)
        console.log('B6ROW', JSON.stringify({ width, cold, round, side: index ? 'reader' : 'base', ms, p95: ms.toSorted((a,b) => a-b)[18] }))
      }
    }
    await page.close()
  }
})
