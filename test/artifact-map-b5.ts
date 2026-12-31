import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'

const tree = JSON.stringify({ name: '大树', depth: 1, children: [0, 1].map(i => ({
  name: `分支${i}`, children: [0, 1].map(j => ({ name: `层${i}${j}`,
    children: Array.from({ length: i || j ? 498 : 499 }, (_, k) => ({ name: `叶${k}` })) })),
})) })
const base = process.env.ARTIFACT_BASE_DIST ?? '.scratch/base'
const app = await baseline()
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const file = `.scratch/B5-${Date.now()}.jsonl`
console.log(file, browser.version(), sha(tree))
try {
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare("UPDATE runs SET output=? WHERE id='report'").run(tree)
  db.close()
  const failures: string[] = []
  const count = process.env.SMOKE ? 2 : 20
  for (const width of process.env.WIDTH ? [Number(process.env.WIDTH)] : [1440, 390]) {
    const pages = await Promise.all([base, 'dist'].map(async build => {
      const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : width === 1440 ? 960 : 844 }, hasTouch: width < 500, isMobile: width < 500 })
      page.setDefaultTimeout(5000)
      page.on('pageerror', e => failures.push(e.name))
      page.on('response', r => { if (r.status() >= 400) failures.push(String(r.status())) })
      await page.route(/\/app\.(js|css)$/, route => route.fulfill({ path: join(build, new URL(route.request().url()).pathname) }))
      const served = page.waitForResponse(r => r.url().endsWith('/app.js'))
      await page.goto(app.url + '/#desk/1/report')
      assert.equal(sha(await (await served).body()), sha(readFileSync(`${build}/app.js`)))
      await page.locator('.art-site').getByRole('button', { name: '打开阅览器' }).click()
      await page.locator('.art-reader .mm-root').filter({ hasText: '大树' }).waitFor()
      return { page, build }
    }))
    for (let round = 1; round <= (process.env.SMOKE ? 1 : 5); round++) for (const cold of [true, false]) {
      for (const { page, build } of pages) {
        await page.bringToFront()
        const rows = await page.evaluate(async ({ cold, count }) => {
          const frame = () => new Promise(requestAnimationFrame)
          const get = (selector: string) => document.querySelector<HTMLElement>(selector)
          function hit(el: HTMLElement) {
            const b = el.getBoundingClientRect()
            return b.width > 10 && el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
          }
          async function wait(selector: string, name?: string) {
            const start = performance.now()
            do {
              await frame()
              const el = get(selector)
              if (el && (!name || el.textContent === name) && hit(el)) return performance.now()
            } while (performance.now() - start < 3000)
            throw Error('no hit ' + selector)
          }
          const rows = []
          for (let i = 0; i < count; i++) {
            if (cold) {
              get('[aria-label="关闭阅览器"]')!.click()
              await frame()
              Array.from(document.querySelectorAll<HTMLButtonElement>('.art-site button')).find(b => b.textContent === '打开阅览器')!.click()
              await frame()
            }
            const open = get('.art-reader .art-links button')!
            open.scrollIntoView({ block: 'center' })
            if (!hit(open) || open.textContent !== '思维导图') throw Error('open')
            const start = performance.now()
            open.click()
            await wait('dialog.mindmap [data-topic="0.1"]', '分支0')
            const toggle = 'dialog.mindmap [aria-label="展开分支0"]'
            const ready = await wait(toggle)
            get(toggle)!.click()
            const end = await wait('dialog.mindmap [data-topic="0.1.1"]', '层00')
            rows.push([ready - start, end - ready, get('.art-page')!.scrollTop])
            get('[aria-label="关闭思维导图"]')!.click()
            await frame()
          }
          return rows
        }, { cold, count })
        assert.deepEqual(failures, [])
        appendFileSync(file, JSON.stringify({ width, cold, round, build: build === base ? 'baseline' : 'candidate', rows }) + '\n')
      }
    }
    for (const { page } of pages) await page.close()
  }
} finally { await browser.close(); await app.close() }
