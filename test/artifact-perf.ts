import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { chromium, type Page } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'

const option = (key: string) => {
  const i = process.argv.indexOf('--' + key)
  return i < 0 ? undefined : process.argv[i + 1]
}
const smoke = process.argv.includes('--smoke')
const traceEnabled = process.argv.includes('--trace')
const rounds = smoke ? 1 : 5
const count = smoke ? 2 : Number(option('samples') ?? 20)
assert.ok(Number.isInteger(count) && count <= 100 && (smoke || count >= 20))
const serial = process.argv.includes('--serial')
const probe = option('case') ?? 'B0'
assert.ok(['B0','B4'].includes(probe))
assert.equal(option('dataset') ?? 'T', 'T')
const directory = resolve('.scratch', probe)
mkdirSync(directory, { recursive: true })
const path = directory + '/' + Date.now() + '.jsonl'
console.log(path)
const record = (row: object) => appendFileSync(path, JSON.stringify(row) + '\n')

async function target(root: string) {
  const base = resolve(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: base, timeout: 5000, encoding: 'utf8' }).trim()
  const js = readFileSync(resolve(base, 'dist/app.js'))
  const revision = git('rev-parse', 'HEAD')
  const product = git('rev-parse', 'HEAD:src', 'HEAD:web')
  git('diff', '--exit-code', 'HEAD', '--', 'src', 'web')
  const start: typeof baseline = (await import(pathToFileURL(resolve(base, 'test/artifact-baseline.ts')).href)).baseline
  const cwd = process.cwd()
  process.chdir(base)
  try {
    const app = await start()
    const row = app.rows.find(r => r.taskId === 5)!
    const served = await fetch(app.url + '/app.js', { signal: AbortSignal.timeout(5000) })
    assert.equal(sha(Buffer.from(await served.arrayBuffer())), sha(js))
    record({ root, revision, product, build: sha(js), gzip: gzipSync(js).length, real: app.real, source: sha(row.output) })
    return { app, row, revision, product, base }
  } finally { process.chdir(cwd) }
}

async function measure(page: Page, sample: string) {
  const row = page.getByRole('link').filter({ hasText: '样本 5' })
  await row.waitFor()
  await row.evaluate(el => el.scrollIntoView({ block: 'center' }))
  return row.evaluate(async (el, sample) => {
    await document.fonts.ready
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
    const start = performance.now()
    const frame = async () => {
      if (performance.now() - start > 4500) throw Error('正文或列表未就绪 ' + location.hash)
      await new Promise(requestAnimationFrame)
    }
    function activate(link: HTMLElement) {
      link.scrollIntoView({ block: 'center', behavior: 'instant' })
      const b = link.getBoundingClientRect()
      if (!link.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))) throw Error('未命中 ' + link.textContent)
      link.click()
    }
    activate(el as HTMLElement)
    let open
    while (!(open = Array.from(document.querySelectorAll<HTMLButtonElement>('.art-site button')).find(b => b.textContent === '阅读全文'))) await frame()
    const fetched = performance.now()
    activate(open)
    let ready = 0
    while (ready < 2) {
      await frame()
      const p = document.querySelector<HTMLElement>('.art-reader .art-body p')
      if (!p?.textContent?.includes(sample)) continue
      const b = p.getBoundingClientRect()
      ready = p.contains(document.elementFromPoint(b.left + 10, b.top + 10)) ? ready + 1 : 0
    }
    const end = performance.now()
    activate(document.querySelector<HTMLButtonElement>('[aria-label="关闭阅览器"]')!)
    while (document.querySelector('dialog.art-reader')) await frame()
    const back = Array.from(document.links).find(a => a.textContent === '返回列表')!
    activate(back)
    while (location.hash !== '#desk' || !Array.from(document.links).some(a => a.textContent?.includes('样本 5'))) await frame()
    return { fetch: fetched - start, render: end - fetched, total: end - start, back: performance.now() - end }
  }, sample, { timeout: 6000 })
}

const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome', timeout: 10000 })
const sides: Awaited<ReturnType<typeof target>>[] = []
let failures = 0
try {
  record({ probe, rounds, count, paired: true, serial, smoke, runtime: process.version, browser: browser.version(), cpu: cpus()[0].model, cores: cpus().length, load: loadavg() })
  sides.push(await target(option('baseline') ?? '.'))
  sides.push(await target('.'))
  assert.equal(sides[0].row.output, sides[1].row.output)
  if (probe === 'B0') assert.equal(sides[0].product, sides[1].product)
  if (option('ref')) assert.equal(sides[0].product, execFileSync('git', ['rev-parse', option('ref') + ':src', option('ref') + ':web'], { encoding: 'utf8', timeout: 5000 }).trim())
  for (const width of (option('width') ? [Number(option('width'))] : [1440,390,320,1360])) for (const cold of [true,false]) {
    const results: number[][] = [[],[]]
    for (let round = 0; round < rounds; round++) {
      const pages = await Promise.all(sides.map(async ({ app, row, base }, side) => {
        const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : width === 320 ? 568 : 844 }, isMobile: width < 500, hasTouch: width < 500, reducedMotion: 'reduce' })
        page.setDefaultTimeout(5000)
        const network: string[] = []
        const scripts = new Set<string>()
        page.on('response', res => {
          if (res.status() >= 400) failures++
          if (res.request().resourceType() === 'script') scripts.add(new URL(res.url()).pathname)
          network.push(res.status() + ' ' + new URL(res.url()).pathname)
        })
        page.on('pageerror', e => { failures++; record({ error: e.name }) })
        const session = await page.context().newCDPSession(page)
        await session.send('Network.setCacheDisabled', { cacheDisabled: cold })
        if (traceEnabled) await session.send('Tracing.start', { categories: 'devtools.timeline,blink.user_timing,v8', transferMode: 'ReportEvents' })
        const samples: Awaited<ReturnType<typeof measure>>[] = []
        const prepare = async (i: number) => {
          if (!i) await page.goto(app.url + '/#desk')
          else if (cold) await page.reload()
          await page.getByRole('link').filter({ hasText: '样本 5' }).waitFor()
        }
        const run = async () => {
          network.length = 0
          const first = row.output.split('\n').find(line => line && !line.startsWith('#'))!.replaceAll('*','').slice(0,12)
          const result = await measure(page, first)
          assert.ok(network.includes('200 /api/runs/' + row.id + '/report'), network.join(','))
          if (!samples.length && round === 0) {
            const entries = [...scripts].sort().map(path => {
              assert.match(path, /^\/[a-zA-Z0-9_-]+\.js$/)
              const bytes = readFileSync(resolve(base, 'dist', path.slice(1)))
              return { path, gzip: gzipSync(bytes).length, sha: sha(bytes) }
            })
            assert.ok(entries.some(e => e.path === '/app.js') && !entries.some(e => /view-worker|ProjectView/.test(e.path)))
            const gzip = entries.reduce((sum, e) => sum + e.gzip, 0)
            record({ scripts: entries, side, gzip, viewport: width, cacheDisabled: cold })
            if (gzip > 257366 * 1.10) failures++
          }
          const measured = { ...result, network: network.splice(0) }
          samples.push(measured)
        }
        return { page, session, prepare, run, samples }
      }))
      try {
        for (let i = 0; i < count; i++) {
          const order = (i + round) % 2 ? [pages[1], pages[0]] : pages
          if (serial) {
            for (const p of order) {
              await p.page.bringToFront()
              await p.prepare(i)
              await p.run()
            }
          } else {
            await Promise.all(order.map(p => p.prepare(i)))
            await Promise.all(order.map(p => p.run()))
          }
        }
      } catch (e) {
        failures++
        await Promise.allSettled(pages.map(({ page }, i) => page.screenshot({ path: directory + '/failure-' + i + '.png' })))
        throw e
      } finally {
        for (const [side, { page, session, samples }] of pages.entries()) {
          record({ width, cold, round, side, samples, failures, load: loadavg() })
          if (traceEnabled) {
            const trace = new Promise<void>(done => session.once('Tracing.tracingComplete', () => done()))
            session.on('Tracing.dataCollected', ({ value }) => {
              for (const { name, dur, ts, tid } of value) if (Number(dur) > 500) appendFileSync(path + '.trace', JSON.stringify({ name, dur, ts, tid }) + '\n')
            })
            await session.send('Tracing.end')
            await trace
          }
          await page.close()
          results[side].push(samples.map(s => s.total).sort((a,b) => a-b)[Math.ceil(count * .95)-1])
        }
      }
    }
    const [a,b] = results.map(values => [...values].sort((x,y) => x-y)[Math.floor(rounds/2)])
    const unstable = probe === 'B0' ? Math.abs(b-a) > 20 && Math.abs(b-a) > .1*a : b > 1500 || b-a > 30 && b > 1.15*a
    console.log({ width, cold, results, a, b, failures, unstable })
    if (unstable || failures) process.exitCode = 1
  }
} finally {
  await browser.close()
  for (const { app } of sides) await app.close()
}
