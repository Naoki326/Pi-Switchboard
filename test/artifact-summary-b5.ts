import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, existsSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { gzipSync } from 'node:zlib'
import { chromium, type Page } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'
import { calls } from './fixture.ts'

const smoke = process.argv.includes('--smoke')
const count = smoke ? 2 : 20
async function measure(page: Page, candidate: boolean, cold: boolean, line: number, sample: string) {
  return page.evaluate(async ({ candidate, cold, line, sample, count }) => {
    const frame = () => new Promise(requestAnimationFrame)
    const get = (css: string) => document.querySelector<HTMLElement>(css)!
    const hit = (el: HTMLElement) => {
      const b = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(16, b.height / 2)))
    }
    const activate = (el: HTMLElement) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      if (!hit(el)) throw Error('miss ' + el.className)
      const start = performance.now()
      el.click()
      return start
    }
    const ready = async (selector: string, text: string) => {
      const start = performance.now()
      do {
        await frame()
        const node = get(selector)
        if (node?.textContent?.includes(text) && hit(node)) return performance.now()
      } while (performance.now() - start < 2000)
      throw Error('not visible ' + selector)
    }
    const result = []
    for (let i = 0; i < count; i++) {
      if (cold || !i) {
        activate(Array.from(document.querySelectorAll<HTMLButtonElement>('.art-site button')).find(b => b.textContent === '打开阅览器')!)
        await frame()
      }
      const pane = get('.art-page')
      pane.scrollTop = 0
      const dest = `.art-body [data-source-line="${line}"][data-located]`
      const heading = get(`.art-body [data-source-line="${line}"]`).textContent!
      const nav = Array.from(document.querySelectorAll<HTMLButtonElement>('.art-index button')).find(b => b.textContent === heading)!
      let start
      if (nav.offsetWidth) start = activate(nav)
      else {
        const select = get('.art-jump select') as HTMLSelectElement
        if (!hit(select)) throw Error('select miss')
        select.selectedIndex = Array.from(select.options).findIndex(o => o.text === heading)
        start = performance.now()
        select.dispatchEvent(new Event('change', { bubbles: true }))
      }
      const toc = await ready(dest, heading) - start
      assertScroll()
      function assertScroll() { if (pane.scrollTop < 1) throw Error('no scroll') }
      let open, jump
      if (candidate) {
        const summary = Array.from(document.querySelectorAll<HTMLButtonElement>('.reader-views button')).find(b => b.textContent === '摘要')
        if (!summary) throw Error('没有摘要入口')
        start = activate(summary)
        open = await ready('.reader-excerpt span', sample) - start
        const item = Array.from(document.querySelectorAll<HTMLButtonElement>('.reader-excerpt')).find(b => b.querySelector('b')?.textContent === heading)!
        start = activate(item)
        jump = await ready(dest, heading) - start
        assertScroll()
      }
      result.push({ toc, open, jump, y: pane.scrollTop })
      if (cold) {
        activate(get('[aria-label="关闭阅览器"]'))
        await frame()
      }
    }
    return result
  }, { candidate, cold, line, sample, count })
}

const app = await baseline()
const path = '.scratch/b5-' + Date.now() + '.jsonl'
console.log(path)
const save = (row: object) => appendFileSync(path, JSON.stringify(row) + '\n')
const browser = await chromium.launch({ executablePath: process.env.CHROME })
let failures = 0
try {
  const row = app.rows[0]
  const builds = ['.scratch/base', 'dist'].map(root => {
    const js = readFileSync(root + '/app.js')
    return { hash: sha(js), gzip: gzipSync(js).length }
  })
  save({ smoke, builds, browser: browser.version(), node: process.version, cores: cpus().length, load: loadavg(), source: sha(row.output) })
  const lines = row.output.split('\n')
  const line = app.real ? 28 : lines.indexOf('## 验证结果') + 1
  const sample = app.real ? lines[2].replaceAll('*', '').slice(0, 10) : '查看本节'
  for (const width of [1440, 390, 320, 1360]) for (const cold of [true, false]) {
    for (let round = 1; round <= (smoke ? 1 : 5); round++) for (const candidate of round % 2 ? [false, true] : [true, false]) {
      const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : width === 320 ? 568 : 844 }, isMobile: width < 500, hasTouch: width < 500 })
      page.setDefaultTimeout(5000)
      page.on('pageerror', () => failures++)
      page.on('response', response => { if (response.status() >= 400) failures++ })
      if (!candidate) await page.route(/\/app\.(js|css)$/, route => route.fulfill({ path: '.scratch/base/' + route.request().url().split('/').at(-1) }))
      try {
        await page.goto(`${app.url}/#desk/5/${row.id}`)
        await page.locator('.art-site').getByRole('button', { name: '打开阅览器' }).waitFor()
        const samples = await measure(page, candidate, cold, line, sample)
        assert.equal(samples.length, count)
        save({ width, cold, round, candidate, samples, failures, load: loadavg() })
        console.log(width, cold, round, candidate, failures)
      } catch (error) {
        save({ width, cold, round, candidate, failures: ++failures })
        await page.screenshot({ path: '.scratch/b5-error.png' })
        throw error
      } finally { await page.close() }
    }
  }
  const requests = existsSync(app.dir + '/requests.jsonl') ? calls(app.dir).length : 0
  save({ requests, failures })
  assert.equal(failures + requests, 0)
} finally { await browser.close(); await app.close() }
