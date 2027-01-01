import assert from 'node:assert/strict'
import { cpSync } from 'node:fs'
import { availableParallelism, loadavg } from 'node:os'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { base, body, oldLibrary } from './artifact-version-fixture.ts'
import { launch } from './fixture.ts'
import type { ArtifactVersion } from '../src/artifacts/versions.ts'

test('B7 同一封存报告，点击至首段可读', { timeout: 120000 }, async t => {
  const { old, dir, digest } = await oldLibrary(t, true)
  cpSync(dir, dir + '-candidate', { recursive: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  t.diagnostic(JSON.stringify({ base, digest, bytes: Buffer.byteLength(body), node: process.version,
    browser: browser.version(), cores: availableParallelism(), load: loadavg() }))
  async function reader(candidate: boolean) {
    const app = candidate ? await launch(dir + '-candidate') : await old.launch(dir)
    t.after(app.close)
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    const requests: string[] = []
    const prefetched: string[] = []
    page.on('request', r => {
      if (candidate && page.url().endsWith('#artifacts') && /\/versions\/|\/runs\/[^/]+\/(report|artifact)/.test(r.url()))
        prefetched.push(r.url())
    })
    page.on('pageerror', e => errors.push(e.message))
    page.on('response', r => {
      if (!r.ok()) errors.push(`${r.status()} ${r.url()}`)
      if (r.url().includes('/versions/') || r.url().includes('/sections/')) requests.push(r.url())
    })
    await page.goto(app.url + (candidate ? '/#artifacts' : '/#desk/1/report'))
    const link = candidate ? page.locator('a').filter({ hasText: '报价报告' }).filter({ hasText: '方乔' }).first()
      : page.locator('.art-site').getByText('打开阅览器')
    const versions: ArtifactVersion[] = candidate ? await app.request('/artifacts') : []
    const report = versions.find(v => v.runId === 'report')
    if (candidate) assert.equal(report?.digest, digest)
    const selector = candidate ? `[data-version-id="${report?.versionId}"] [data-block="amount"]`
      : '.art-reader [data-run="report"] .art-body [data-block="amount"] .art-text'
    await link.waitFor()
    assert.deepEqual(requests, [])
    return async () => {
      requests.length = 0
      await link.evaluate((el, { selector, body }) => {
        performance.clearResourceTimings()
        el.addEventListener('click', () => {
          const start = performance.now()
          Reflect.set(window, 'timing', new Promise((resolve, reject) => {
            function frame() {
              const block = document.querySelector(selector)
              const box = block?.getBoundingClientRect()
              if (block && box && box.top >= 0 && box.top < innerHeight && block.checkVisibility() && block.textContent === body) {
                const end = performance.now()
                const reads = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
                  .filter(r => r.startTime >= start && /\/versions\/|\/sections\//.test(r.name))
                const read = reads.at(-1)
                if (!read) return reject(Error('正文没有对应的请求记录'))
                return resolve({ ms: end - start, response: read.responseEnd - start })
              }
              if (performance.now() - start > 4000) return reject(Error('首段未显示或正文不符'))
              requestAnimationFrame(frame)
            }
            requestAnimationFrame(frame)
          }))
        }, { once: true })
      }, { selector, body })
      await link.click()
      const timing: { ms: number; response: number } = await page.evaluate(() => Reflect.get(window, 'timing'))
      assert.ok(requests.length && timing.response > 0 && timing.ms >= timing.response)
      assert.deepEqual(errors, [])
      if (candidate) await page.getByRole('link', { name: '全部作品', exact: true }).click()
      else await page.getByRole('button', { name: '关闭阅览器', exact: true }).click()
      await page.locator(selector).waitFor({ state: 'detached' })
      await link.waitFor()
      assert.deepEqual(prefetched, [])
      return timing
    }
  }
  const baseline = await reader(false)
  await baseline()
  const candidate = await reader(true)
  await candidate()
  const runs: Record<'baseline' | 'candidate', { ms: number; response: number }[]> = { baseline: [], candidate: [] }
  for (let i = 0; i < 30; i++) {
    runs.baseline.push(await baseline())
    runs.candidate.push(await candidate())
  }
  const p95 = (key: keyof typeof runs) => runs[key].map(r => r.ms).sort((a, b) => a - b)[28]
  const limit = p95('baseline') * 1.2 + 100
  t.diagnostic(JSON.stringify({ runs, baseline: p95('baseline'), candidate: p95('candidate'), limit, load: loadavg() }))
  assert.ok(p95('candidate') <= limit)
})
