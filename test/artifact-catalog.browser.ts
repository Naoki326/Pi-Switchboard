import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import test from 'node:test'
import { recordViews } from '../src/artifacts/catalog.ts'
import { catalogFixture, sample } from './artifact-catalog-fixture.ts'
import { launch } from './fixture.ts'

test('B3 百包目录与旧接口', { timeout: 90000 }, async t => {
  const baseline = new URL('../.scratch/base/test/fixture.ts', import.meta.url)
  if (!existsSync(baseline)) return t.skip('先按 AR-15 证据说明导出基准到 .scratch/base')
  const base: typeof launch = (await import(baseline.href)).launch
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const rows: unknown[] = []
  const sides = []
  for (const [label, boot] of [['base', base], ['head', launch]] as const) {
    const app = await boot()
    t.after(app.close)
    const { db, start, digest } = await catalogFixture(app)
    t.after(() => db.close())
    const fixed = start(Array.from({ length: 100 }, (_, i) => sample('view' + i)))
    const catalog = label === 'head' || !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='view_catalog'").get()
    if (catalog) await recordViews(db, app.dir, fixed.id, 'project')
    const prefix = '/api/runs/' + fixed.id
    const paths = { report: prefix + '/report', tasks: '/api/tasks', body: prefix + '/artifact',
      ...(catalog ? { views: prefix + '/artifact/views', empty: '/api/runs/report/artifact/views' } : {}) }
    const page = await browser.newPage()
    await page.goto(app.url + '/favicon.svg')
    sides.push({ label, page, paths, digest })
  }
  for (const mode of ['cold', 'warm']) for (let round = 0; round < 5; round++) for (let i = 0; i < 20; i++) {
    for (const { label, page, paths, digest } of (round + i) % 2 ? sides : [...sides].reverse()) {
      const results = await page.evaluate(async ({ paths, mode, digest }) => {
        const out = []
        for (const [name, path] of Object.entries(paths)) {
          if (!path) continue
          const start = performance.now()
          const response = await fetch(path, { cache: mode === 'cold' ? 'reload' : 'default' })
          const text = await response.text()
          const data = JSON.parse(text)
          const ms = performance.now() - start
          if (!response.ok || (name === 'views' && (data.views.length !== 100 || data.digest !== digest || data.matches[0].ids.length !== 100)) ||
              (name === 'empty' && data.views.length) || (name === 'body' && data.digest !== digest) ||
              (name === 'tasks' && data.length !== 2) || (name === 'report' && data.output !== '说明')) throw Error(name + response.status)
          out.push({ name, ms: +ms.toFixed(3), bytes: new TextEncoder().encode(text).length, status: response.status })
        }
        return out
      }, { paths, mode, digest })
      rows.push({ label, mode, round, i, results })
    }
  }
  assert.equal(rows.length, 400)
  writeFileSync('.scratch/b3.jsonl', rows.map(r => JSON.stringify(r)).join('\n') + '\n')
})
