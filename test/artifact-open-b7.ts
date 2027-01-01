import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { availableParallelism, loadavg } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import { parseArgs } from 'node:util'
import { chromium, type Browser, type Locator, type Response } from 'playwright-core'
import { sha } from './artifact-baseline.ts'
import { rehearsal, type Delivery } from './artifact-projects.ts'

const { values: { smoke, project, width, versions } } = parseArgs({ options: {
  versions: { type: 'boolean' },
  smoke: { type: 'boolean', default: false }, project: { type: 'string' }, width: { type: 'string' },
} })
assert.ok(project === undefined || project === 'N1' || project === 'S', '--project N1|S')
assert.ok(width === undefined || width === '1440' || width === '390', '--width 1440|390')
const samples = [
  { kind: 'N1', base: process.env.DIRECTOR_PROJECT, file: 'n1-new', alt: '第 1 格',
    image: 'a44c16b18e24b6ee716747188cb0a4d96bbaaa3c463e2c2be6e340b802764c1b' },
  { kind: 'S', base: process.env.SOFTWARE_PROJECT, file: 's', alt: '休息 · 桌面',
    image: 'ee736519707e38fbc88fb77f99efdb91b4b53e43a148a740332c5a9cf31db11f' },
] as const
const out = `.scratch/open-B7-${Date.now()}-${process.pid}.jsonl`
const record = (row: object) => appendFileSync(out, JSON.stringify(row) + '\n')
const fingerprint = () => Object.fromEntries(readdirSync('dist', { recursive: true, withFileTypes: true })
  .filter(file => file.isFile()).map(file => join(file.parentPath, file.name)).sort()
  .map(path => [relative('dist', path), sha(readFileSync(path))]))

type Target = { src: string; alt: string; run: string; image: string }
type Timing = { start: number; decode: number; first: number; stable: number; x: number; y: number;
  sent: number; received: number; longTasks: number[]; scrolled: boolean }

async function arm(tab: Locator, target: Target) {
  await tab.evaluate((el, expected) => {
    Reflect.deleteProperty(window, 'openTiming')
    el.addEventListener('click', event => {
      if (!event.isTrusted) return
      const start = performance.now()
      const pane = el.closest('.art-page')!
      const counters = Reflect.get(window, 'bridgeCounts')
      const { sent, received } = counters
      const tasks: PerformanceEntry[] = []
      const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()))
      observer.observe({ type: 'longtask' })
      const timing = new Promise<Timing>((resolve, reject) => {
        let first = 0, decode = 0, scrolled = false, image: HTMLImageElement | undefined
        const timeout = setTimeout(() => reject(Error('首图未就绪')), 5000)
        async function frame() {
          if (performance.now() - start > 5000) return
          const media = pane.querySelector('.view-surface .vs-media')
          const img = media?.querySelector('img')
          if (!img) {
            first = 0
            if (media && !scrolled && media.getBoundingClientRect().top >= pane.getBoundingClientRect().bottom) {
              media.scrollIntoView({ block: 'center' })
              scrolled = true
            }
            return requestAnimationFrame(frame)
          }
          if (pane.getAttribute('data-run') !== expected.run || img.src !== expected.src || !img.alt.includes(expected.alt)) {
            return reject(Error('首图与所读交付不符'))
          }
          if (image !== img) {
            first = 0
            image = img
            try { await img.decode() } catch { return reject(Error('首图解码失败')) }
            decode = performance.now() - start
            return requestAnimationFrame(frame)
          }
          const button = img.closest('button')!
          const box = img.getBoundingClientRect(), area = pane.getBoundingClientRect()
          // The image uses object-fit: contain. Exclude the letterbox from the hit test.
          const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight)
          const dx = (box.width - scale * img.naturalWidth) / 2, dy = (box.height - scale * img.naturalHeight) / 2
          const left = Math.max(0, box.left + dx, area.left), right = Math.min(innerWidth, box.right - dx, area.right)
          const top = Math.max(0, box.top + dy, area.top), bottom = Math.min(innerHeight, box.bottom - dy, area.bottom)
          const x = Math.floor((left + right) / 2), y = Math.floor((top + bottom) / 2)
          const clipped = bottom - top < 44 || right - left < 44
          if (clipped || !img.complete || !img.naturalWidth || !img.checkVisibility({ opacityProperty: true }) ||
            document.elementFromPoint(x, y) !== img || button.matches(':disabled,[aria-disabled=true]') || button.ariaPressed !== 'false') {
            first = 0
            if (!scrolled && clipped) {
              img.scrollIntoView({ block: 'center' })
              scrolled = true
            }
          } else if (first) {
            const stable = performance.now() - start
            clearTimeout(timeout)
            tasks.push(...observer.takeRecords())
            observer.disconnect()
            resolve({ start: performance.timeOrigin + start, decode, first, stable, x, y, scrolled,
              sent: counters.sent - sent, received: counters.received - received,
              longTasks: tasks.filter(t => t.startTime + t.duration > start).map(t => t.duration) })
            return
          } else first = performance.now() - start
          requestAnimationFrame(frame)
        }
        requestAnimationFrame(frame)
      })
      Reflect.set(window, 'openTiming', timing)
    }, { capture: true, once: true })
  }, target)
}

async function reader(browser: Browser, doc: Delivery, name: string, target: Target, size: number, cold: boolean) {
  const touch = size === 390
  const page = await browser.newPage({ viewport: { width: size, height: touch ? 844 : 960 }, hasTouch: touch })
  page.setDefaultTimeout(7000)
  const press = (el: Locator) => touch ? el.tap() : el.click()
  let errors = 0, imageResponse: Response | undefined
  page.on('pageerror', () => errors++)
  page.on('response', response => {
    if (response.url() === target.src && response.status() === 200) imageResponse = response
  })
  const cdp = await page.context().newCDPSession(page)
  const requests = new Map<string, { time: number; asset: boolean; image: boolean; first: boolean; failed: boolean }>()
  cdp.on('Network.requestWillBeSent', ({ requestId, request, wallTime, type }) => {
    if (!request.url.startsWith('http')) return
    requests.set(requestId, { time: wallTime * 1000, asset: request.url.includes('/assets/'),
      image: type === 'Image', first: request.url === target.src, failed: false })
  })
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const item = requests.get(requestId)
    if (item && response.status >= 400) item.failed = true
  })
  cdp.on('Network.loadingFailed', ({ requestId }) => {
    const item = requests.get(requestId)
    if (item) item.failed = true
  })
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: cold })
  await page.addInitScript(() => {
    if (window !== top) return
    const counts = { sent: 0, received: 0 }
    Reflect.set(window, 'bridgeCounts', counts)
    window.MessageChannel = class extends MessageChannel {
      constructor() {
        super()
        this.port1.addEventListener('message', e => { if (e.data?.api === 1) counts.received++ })
        this.port1.postMessage = new Proxy(this.port1.postMessage, { apply(send, port, args) {
          if (args[0]?.api === 1) counts.sent++
          return Reflect.apply(send, port, args)
        } })
      }
    }
  })
  await page.goto(doc.url)
  const main = page.locator('.art-reader .art-page[aria-label="正在阅读"]')
  const tab = main.locator('.reader-views').getByRole('button', { name, exact: true })
  async function open(key: object) {
    requests.clear()
    await press(page.locator('.art-site').getByText('打开阅览器'))
    await main.locator('.art-body [data-block]').first().waitFor()
    assert.equal(page.workers().length, 0)
    await arm(tab, target)
    await press(tab)
    const { start, x, y, ...timing }: Timing = await page.evaluate(() => Reflect.get(window, 'openTiming'))
    const active = page.workers()
    assert.equal(active.length, 1)
    assert.equal(await page.locator('iframe').count(), 1)
    if (touch) await page.touchscreen.tap(x, y)
    else await page.mouse.click(x, y)
    await main.locator('.vs-media').first().locator('button[aria-pressed=true]').waitFor()
    assert.ok(imageResponse, '缺少首图响应')
    assert.equal(sha(await imageResponse.body()), target.image, '首图响应与原件不符')
    const closed = active[0].waitForEvent('close', { timeout: 2000 }).catch(() => undefined)
    await press(page.getByRole('button', { name: '关闭阅览器', exact: true }))
    await main.waitFor({ state: 'detached' })
    await Promise.all([closed, page.locator('iframe').waitFor({ state: 'detached', timeout: 2000 }).catch(() => undefined)])
    const workers = page.workers().length, frames = await page.locator('iframe').count()
    const all = [...requests.values()]
    const selected = all.filter(r => r.time >= start && r.time <= start + timing.stable)
    const failed = selected.filter(r => r.failed).length
    record({ ...key, ...timing, requests: selected.length, assets: selected.filter(r => r.asset).length,
      firstBeforeClick: all.some(r => r.first && r.time < start), images: selected.filter(r => r.image).length,
      failed, errors, workers, frames, load: loadavg()[0] })
    assert.equal(workers + frames + errors + failed, 0)
    assert.ok(timing.sent && timing.received && selected.length)
    return timing.stable
  }
  return { open, close: () => page.close() }
}

if (versions) await import('./artifact-open-versions.ts')
else test('B7 专业视图冷开和热开至首图可操作', { timeout: 1800000 }, async t => {
  mkdirSync('.scratch', { recursive: true })
  process.env.TMPDIR = resolve('.scratch')
  console.log(out)
  const host = fingerprint()
  const { app, project: setup } = await rehearsal(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  record({ host, fingerprint: sha(JSON.stringify(host)), browser: browser.version(), cores: availableParallelism(), load: loadavg(), smoke })
  for (const { kind, base, file, alt, image } of samples) {
    if (project && project !== kind) continue
    assert.ok(base)
    const path = kind === 'N1' ? app.project : app.second
    // Give the temporary project its own ignore boundary inside the host's ignored .scratch.
    execFileSync('git', ['init', '-q'], { cwd: path })
    const owner = await setup(base, path)
    owner.install(base)
    const doc = await owner.deliver(`.scratch/${file}.json`).catch(() => {
      throw Error(`${kind} 演练交付未完成，请在 .scratch 核查 lab 记录`)
    })
    const [plugin] = await doc.views()
    const asset = doc.draft.assets.find(a => a.mediaType === 'image/png')!
    assert.equal(asset.digest, image)
    const src = `${doc.api}/assets/${encodeURIComponent(asset.id)}?taskId=${doc.task}&digest=${doc.digest}`
    const target = { src, run: doc.id, alt, image }
    record({ kind, digest: doc.digest, image, plugin: plugin.digest, version: plugin.version })
    for (const size of [1440, 390]) {
      if (width && Number(width) !== size) continue
      const create = (cold: boolean) => reader(browser, doc, plugin.name, target, size, cold)
      const rounds = { cold: [] as number[], hot: [] as number[] }
      for (let round = 0; round < (smoke ? 1 : 5); round++) for (const cold of round % 2 ? [false, true] : [true, false]) {
        const group = { kind, width: size, round, cold }
        const warm = cold ? undefined : await create(false)
        const times = []
        for (let i = cold ? 0 : -1; i < (smoke ? 1 : 20); i++) {
          const ui = warm ?? await create(true)
          const key = { ...group, i, warmup: i < 0 }
          try {
            const elapsed = await ui.open(key)
            if (i >= 0) times.push(elapsed)
          } catch (error) {
            record({ ...key, failure: true })
            appendFileSync(out + '.error', error instanceof Error ? String(error.stack) : String(error))
            throw Error(`打开验证失败，详见 ${out}.error`)
          } finally { if (!warm) await ui.close() }
        }
        await warm?.close()
        assert.deepEqual(fingerprint(), host)
        const mode = cold ? 'cold' : 'hot'
        if (!smoke) rounds[mode].push(times.sort((a, b) => a - b)[18])
        console.log(kind, size, round, mode, times.length)
      }
      if (!smoke) for (const [mode, p95] of Object.entries(rounds)) {
        const sorted = p95.toSorted((a, b) => a - b)
        record({ kind, width: size, mode, p95, min: sorted[0], median: sorted[2], max: sorted[4] })
      }
    }
  }
  record({ end: sha(JSON.stringify(fingerprint())) })
})
