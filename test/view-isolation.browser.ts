import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { build } from 'esbuild'
import { chromium, type Page } from 'playwright-core'
import { samples, sha } from './artifact-baseline.ts'
import type { openView } from '../web/views/bridge.ts'
import type { ViewResult } from '../web/views/protocol.ts'

declare global {
  interface Window {
    bridge: { openView: typeof openView }
    view: ReturnType<typeof openView>
    replies: (ViewResult | string)[]
    counts: () => number[]
    tasks: number[]
  }
}

const rows = samples().filter(row => row.taskId === 8)
const shots: string[] = rows.map(row => JSON.parse(row.output).play?.[12] ?? JSON.parse(row.output).notes[0])
assert.ok(shots.every(text => typeof text === 'string' && text.length))
const fixture = `export function mount(c){return {tree:c.sections[0].blocks[0].text}}
export function update(e){return {tree:e.key,selection:{sectionId:'here'}}}
export function dispose(){}`
const context = { title: 'Sample', version: '1', sections: [{ id: 'here', title: '', blocks: [{ id: 'text', text: shots[0] }] }], projection: {}, assetIds: [] }
const perf = process.env.B7 === '1'
const log = (record: object) => appendFileSync('.scratch/b7.jsonl', JSON.stringify(record) + '\n')

async function start(page: Page, source: string) {
  await page.evaluate(({ context, source }) => {
    window.replies = []
    const replies = window.replies
    window.view = window.bridge.openView({ source, context, targets: [{ sectionId: 'here' }],
      onResult: r => replies.push(r), onError: e => replies.push(e) })
  }, { context, source })
  await page.waitForFunction(() => window.replies.length > 0)
  return page.evaluate(() => window.replies[0])
}

async function exercise(page: Page, url: string) {
  await page.goto(url)
  await page.locator('article').evaluate((el, text) => { el.textContent = text }, shots[0])
  const inspect = `export async function mount(){
    let blocked = false
    try { await import('${url}/resource.js') } catch { blocked = true }
    return {tree:[origin,blocked,typeof document,typeof parent,typeof localStorage,typeof indexedDB,typeof caches,
      typeof Worker,typeof SharedWorker,typeof fetch,typeof WebSocket,typeof postMessage,typeof importScripts,typeof URL.createObjectURL]}
  } export function update(){} export function dispose(){}`
  assert.deepEqual(await start(page, inspect), { tree: ['null', true, ...Array(12).fill('undefined')] })
  assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts')
  await page.evaluate(() => window.view.dispose())
  assert.deepEqual(await start(page, fixture), { tree: shots[0] })
  await page.evaluate(() => {
    window.postMessage({ type: 'result', selection: { sectionId: 'here' } }, '*')
    document.querySelector('button')!.onclick = e => window.view.update({ type: 'select', key: 'ok' }, e)
  })
  await page.locator('button').click()
  await page.waitForFunction(() => window.replies.length === 2)
  assert.deepEqual(await page.evaluate(() => window.replies[1]), { tree: 'ok', selection: { sectionId: 'here' } })
  await page.evaluate(() => document.querySelector('button')!.click())
  await page.waitForFunction(() => window.replies.length === 3)
  assert.equal(await page.evaluate(() => window.replies[2]), 'selection')
  for (const [body, reason] of [
    ['throw Error()', 'compute'], ['return {tree:0,selection:{sectionId:"here"}}', 'selection'],
    ['return {tree:"字".repeat(100000)}', 'limit'], ['return {tree:0,action:"write"}', 'protocol'],
  ]) assert.equal(await start(page, `export function mount(){${body}} export function update(){} export function dispose(){}`), reason)
  assert.equal(await start(page, 'x'.repeat(524289)), 'limit')
  assert.deepEqual(await start(page, fixture.replace('return {tree:e.key,selection:{sectionId:\'here\'}}', 'return {tree:1}')), { tree: shots[0] })
  await page.evaluate(async () => {
    for (let i = 0; i < 30; i++) {
      window.view.update({ type: 'resize', width: 10, height: 10 })
      while (window.replies.length < i + 2) await new Promise(r => setTimeout(r, 1))
    }
  })
  assert.equal(await page.evaluate(() => window.replies.at(-1)), 'limit')
  await start(page, fixture.replace('function update(e){', 'async function update(e){await new Promise(r=>setTimeout(r,20));'))
  const previous = await page.evaluateHandle(() => {
    window.view.update({ type: 'focus', target: { sectionId: 'here' } })
    window.view.dispose()
    window.view.dispose()
    return window.replies
  })
  await page.locator('article').evaluate((el, text) => { el.textContent = text }, shots[1])
  const worker = page.waitForEvent('worker')
  const busy = start(page, 'export function mount(){while(true){}} export function update(){} export function dispose(){}')
  const busyWorker = await worker
  let stopped = 0
  busyWorker.on('close', () => { stopped = performance.now() })
  await page.locator('input').fill('host')
  const input = []
  for (let i = 0; i < 100; i++) {
    const start = performance.now()
    await page.keyboard.press('x')
    assert.equal(await page.locator('input').inputValue(), 'host' + 'x'.repeat(i + 1))
    input.push(performance.now() - start)
  }
  await page.mouse.wheel(0, 150)
  await page.waitForFunction(() => scrollY > 0)
  assert.equal(await busy, 'timeout')
  const timeoutAt = performance.now()
  while (!stopped && performance.now() - timeoutAt < 260) await page.waitForTimeout(5)
  const cleanup = Math.max(0, (stopped || performance.now()) - timeoutAt)
  log({ cleanup, input, workers: page.workers().length, frames: page.frames().length })
  assert.ok(cleanup <= 250)
  assert.equal(await previous.evaluate(list => list.length), 1)
  assert.equal(await page.locator('article').textContent(), shots[1])
  assert.equal(await page.locator('input').inputValue(), 'host' + 'x'.repeat(100))
  assert.equal(page.workers().length, 0)
  await page.waitForFunction(() => !document.querySelector('iframe'))
  assert.equal(page.frames().length, 1)
}

async function measure(page: Page) {
  return page.evaluate(async ({ context, source }) => {
    const body = document.querySelector('article')!
    const button = document.querySelector('button')!
    const input = document.querySelector('input')!
    const frame = () => new Promise(requestAnimationFrame)
    const hit = (el: HTMLElement) => {
      const box = el.getBoundingClientRect()
      if (document.elementFromPoint(box.x + 5, box.y + 5) !== el) throw Error('missing hit')
    }
    const text = context.sections[0].blocks[0].text
    body.textContent = text
    await frame()
    hit(body)
    const before = window.counts()
    const start = performance.now()
    let view: ReturnType<typeof openView>
    let failure!: (code: string) => void
    const failed = new Promise<string>(resolve => { failure = resolve })
    await new Promise<void>((resolve, reject) => {
      button.onclick = () => {
        view = window.bridge.openView({ source, context, targets: [], onResult: ({ tree }) => {
          if (tree !== text) return reject(Error('wrong content'))
          button.textContent = text
          resolve()
        }, onError: code => { failure(code); reject(Error(code)) } })
      }
      button.click()
    })
    await frame()
    hit(button)
    const ready = performance.now()
    view!.update({ type: 'resize', width: 42, height: 10 })
    if (await failed !== 'compute') throw Error('wrong failure')
    button.textContent = 'Open'
    button.onclick = null
    hit(body)
    input.focus()
    if (document.activeElement !== input || body.textContent !== text) throw Error('host unavailable')
    const recovered = performance.now()
    while (document.querySelector('iframe')) {
      if (performance.now() - recovered > 250) throw Error('frame leak')
      await frame()
    }
    const [ports, listeners, messages] = window.counts().map((v, i) => v - before[i])
    if (ports || listeners || messages !== 3) throw Error('channel mismatch ' + [ports, listeners, messages])
    return { open: ready - start, recovery: recovered - ready, messages, long: window.tasks.splice(0) }
  }, { context, source: fixture.replace('function update(e){', 'function update(e){throw Error();') })
}

test('isolated computation, failure recovery and teardown', { timeout: 180000 }, async t => {
  const js = (await build({ entryPoints: ['web/views/bridge.ts'], write: false, minify: true, bundle: true, globalName: 'bridge' })).outputFiles[0].text
  const unexpected: string[] = []
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/') unexpected.push(req.method + ' ' + req.url)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"><article></article><button>Open</button><input><div style="height:200vh"></div>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const browser = await chromium.launch({ executablePath: process.env.CHROME, channel: 'chrome' })
  t.after(() => browser.close())
  mkdirSync('.scratch', { recursive: true })
  if (perf) log({ browser: browser.version(), cpu: cpus()[0].model, load: loadavg(), real: !!process.env.ARTIFACT_SAMPLES,
    source: rows.map(r => sha(r.output)), host: sha(readFileSync('dist/app.js')), bridge: sha(js) })
  await Promise.all((perf ? [1440, 390, 320, 1360] : [1440]).map(async width => {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500, isMobile: width < 500 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => unexpected.push(e.name))
    page.on('request', req => { if (req.url().startsWith('http') && req.url() !== url + '/') unexpected.push('network') })
    await page.addInitScript({ content: `if (self === top) { ${js} window.bridge = bridge }` })
    await page.addInitScript(() => {
      if (self !== top) return
      window.tasks = []
      new PerformanceObserver(list => window.tasks.push(...list.getEntries().map(e => e.duration))).observe({ type: 'longtask' })
      const ports = new Set<MessagePort>()
      let messages = 0
      const { postMessage, close } = MessagePort.prototype
      MessagePort.prototype.postMessage = function (data) { messages++; postMessage.call(this, data, {}) }
      MessagePort.prototype.close = function () { ports.delete(this); close.call(this) }
      window.MessageChannel = class extends MessageChannel {
        constructor() { super(); ports.add(this.port1); ports.add(this.port2) }
      }
      window.counts = () => [ports.size, [...ports].filter(p => p.onmessage || p.onmessageerror).length, messages]
    })
    if (!perf) await exercise(page, url)
    if (perf) {
      const session = await page.context().newCDPSession(page)
      for (let round = 0; round < 5; round++) for (const cold of [true, false]) {
        await session.send('Network.setCacheDisabled', { cacheDisabled: cold })
        const results = []
        for (let i = 0; i < 20; i++) {
          if (cold || !i) await page.goto(url)
          const closed = page.waitForEvent('worker').then(worker => worker.waitForEvent('close'))
          results.push(await measure(page))
          await closed
          assert.equal(page.workers().length, 0)
        }
        log({ width, round, cold, results, unexpected: unexpected.length })
      }
    }
    await page.close()
  }))
  assert.deepEqual(unexpected, [])
})
