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
    failedAt: number
    mountAt: number
    closeDuring?: string
    disposedAt: number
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
const log = (record: object) => appendFileSync(perf ? '.scratch/b7.jsonl' : '.scratch/isolation.jsonl', JSON.stringify(record) + '\n')

async function open(page: Page, source: string) {
  await page.evaluate(({ context, source }) => {
    window.mountAt = window.failedAt = 0
    window.replies = []
    const replies = window.replies
    window.view = window.bridge.openView({ source, context, targets: [{ sectionId: 'here' }],
      onResult: r => replies.push(r), onError: e => { window.failedAt = Date.now(); replies.push(e) } })
  }, { context, source })
}

async function start(page: Page, source: string) {
  await open(page, source)
  await page.waitForFunction(() => window.replies.length > 0)
  return page.evaluate(() => window.replies[0])
}

async function closeBusy(page: Page) {
  for (const stage of ['mount', 'update', 'dispose']) {
    const closed = page.waitForEvent('worker').then(w => w.waitForEvent('close')).then(() => Date.now())
    const source = fixture.replace(new RegExp(`function ${stage}\\(.*?\\)\\{`), '$&while(true){}')
    await page.evaluate(stage => { window.closeDuring = stage; window.disposedAt = 0 }, stage)
    if (stage === 'mount') await open(page, source)
    else {
      assert.deepEqual(await start(page, source), { tree: shots[0] })
      if (stage === 'update') assert.ok(await page.evaluate(() => window.view.update({ type: 'resize', width: 20, height: 20 })))
      else await page.evaluate(() => window.view.dispose())
    }
    const exit = await closed - await page.evaluate(() => window.disposedAt)
    await page.waitForFunction(() => !document.querySelector('iframe'))
    assert.equal(page.workers().length, 0)
    assert.deepEqual(await page.evaluate(() => window.counts().slice(0, 2)), [0, 0])
    assert.deepEqual(await page.evaluate(() => window.replies), stage === 'mount' ? [] : [{ tree: shots[0] }])
    log({ stage, exit })
    assert.ok(exit >= 0 && exit <= 250, `${stage} close took ${exit} ms`)
  }
}

async function exercise(page: Page, url: string) {
  await page.goto(url)
  assert.equal(await page.evaluate(() => performance.getEntriesByType('resource').length), 0)
  await page.locator('article').evaluate((el, text) => { el.textContent = text }, shots[0])
  await page.route('**/view-worker.js', route => route.fulfill({ status: 404 }), { times: 1 })
  assert.equal(await start(page, fixture), 'unsupported')
  await open(page, fixture)
  await page.evaluate(() => window.view.dispose())
  assert.deepEqual(await page.evaluate(() => window.replies), [])
  assert.deepEqual(await page.evaluate(() => window.counts().slice(0, 2)), [0, 0])
  const inspect = `export async function mount(){
    let blocked = false
    try { await import('${url}/resource.js') } catch { blocked = true }
    return {tree:[blocked,typeof origin,typeof document,typeof parent,typeof localStorage,typeof indexedDB,typeof caches,
      typeof Worker,typeof SharedWorker,typeof fetch,typeof WebSocket,typeof postMessage,typeof importScripts,typeof URL,
      typeof MessagePort,typeof BroadcastChannel,typeof WebAssembly,typeof globalThis.self,typeof process,typeof require]}
  } export function update(){} export function dispose(){}`
  assert.deepEqual(await start(page, inspect), { tree: [true, ...Array(19).fill('undefined')] })
  assert.equal(await page.frames()[1].evaluate(() => origin), 'null')
  assert.equal(await page.workers()[0].evaluate(() => origin), 'null')
  assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts')
  await page.evaluate(() => window.view.dispose())
  const other = await page.evaluateHandle(({ source, context }) => {
    const replies: (ViewResult | string)[] = []
    const view = window.bridge.openView({ source, context, targets: [{ sectionId: 'other' }],
      onResult: result => replies.push(result), onError: error => replies.push(error) })
    return { view, replies }
  }, { source: fixture, context: { ...context, version: '2', sections: [{ id: 'other', title: '', blocks: [{ id: 'text', text: shots[1] }] }] } })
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
  assert.deepEqual(await other.evaluate(({ replies, view }) => { view.dispose(); return replies }), [{ tree: shots[1] }])
  for (const [body, reason] of [
    ['throw Error()', 'compute'], ['return {tree:0,selection:{sectionId:"here"}}', 'selection'],
    ['return {tree:new ArrayBuffer(32*1024*1024).byteLength}', 'compute'],
    ['return {tree:0,toJSON(){while(true){}}}', 'timeout'],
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
  assert.equal(await start(page, `import '${url}/resource.js';${fixture}`), 'compute')
  assert.equal(await start(page, `while(true){};${fixture}`), 'timeout')
  assert.equal(await start(page, `function f(){queueMicrotask(f)}f();${fixture}`), 'timeout')
  const busyUpdate = `const x = await Promise.resolve(42); export function mount(){return {tree:x}}
    export function update(){while(true){}} export function dispose(){}`
  assert.deepEqual(await start(page, busyUpdate), { tree: 42 })
  const updated = page.workers()[0].waitForEvent('close').then(() => Date.now())
  const updateAt = Date.now()
  assert.ok(await page.evaluate(() => window.view.update({ type: 'resize', width: 20, height: 20 })))
  await page.waitForFunction(() => window.replies.length === 2)
  assert.equal(await page.evaluate(() => window.replies[1]), 'timeout')
  const updateExit = await updated - updateAt
  log({ updateExit })
  assert.ok(updateExit <= 250)
  assert.deepEqual(await start(page, fixture.replace('function update(e){', 'async function update(e){await Promise.resolve();')), { tree: shots[0] })
  const previous = await page.evaluateHandle(() => {
    window.view.update({ type: 'focus', target: { sectionId: 'here' } })
    window.view.dispose()
    window.view.dispose()
    return window.replies
  })
  await page.locator('article').evaluate((el, text) => { el.textContent = text }, shots[1])
  await page.waitForFunction(() => !document.querySelector('iframe'))
  await closeBusy(page)
  await page.locator('input').fill('host')
  const worker = page.waitForEvent('worker')
  const busy = start(page, 'export function mount(){while(true){}} export function update(){} export function dispose(){}')
  const busyWorker = await worker
  const stopped = busyWorker.waitForEvent('close', { timeout: 9000 }).then(() => Date.now())
  const timing = busy.then(async reason => {
    const timeoutAt = await page.evaluate(() => window.failedAt)
    await page.waitForFunction(() => !document.querySelector('iframe'))
    const frameCleanup = Date.now() - timeoutAt
    return { reason, frameCleanup, cleanup: await stopped - timeoutAt }
  })
  await page.waitForFunction(() => window.mountAt > 0, undefined, { polling: 2 })
  const input = []
  const presses = []
  for (let i = 0; i < 100; i++) {
    presses.push(Date.now())
    const start = performance.now()
    await page.keyboard.press('x')
    assert.equal(await page.locator('input').inputValue(), 'host' + 'x'.repeat(i + 1))
    input.push(performance.now() - start)
  }
  await page.mouse.wheel(0, 150)
  await page.waitForFunction(() => scrollY > 0)
  const { reason, frameCleanup, cleanup } = await timing
  assert.equal(reason, 'timeout')
  const { failedAt, mountAt } = await page.evaluate(() => ({ failedAt: window.failedAt, mountAt: window.mountAt }))
  const during = presses.filter(t => t < failedAt).length
  log({ cleanup, frameCleanup, input, during, mountMs: failedAt - mountAt, workers: page.workers().length, frames: page.frames().length })
  assert.ok(during > 0)
  assert.ok(input.slice(0, during).sort((a, b) => a - b)[Math.ceil(during * .95) - 1] <= 150)
  assert.ok(frameCleanup <= 250)
  assert.ok(failedAt - mountAt + cleanup <= 250)
  assert.equal(await previous.evaluate(list => list.length), 1)
  assert.equal(await page.locator('article').textContent(), shots[1])
  assert.equal(await page.locator('input').inputValue(), 'host' + 'x'.repeat(100))
  assert.equal(page.workers().length, 0)
  assert.equal(page.frames().length, 1)
  assert.deepEqual(await page.evaluate(() => window.counts().slice(0, 2)), [0, 0])
  assert.ok(input.sort((a, b) => a - b)[94] <= 150)
  return cleanup
}

async function auditExit(page: Page, url: string) {
  const session = await page.context().newCDPSession(page)
  await session.send('Performance.enable')
  async function resources() {
    await session.send('HeapProfiler.collectGarbage')
    const objectGroup = 'audit'
    const { result } = await session.send('Runtime.evaluate', { expression: 'MessagePort.prototype', objectGroup })
    const { objects } = await session.send('Runtime.queryObjects', { prototypeObjectId: result.objectId!, objectGroup })
    const count = await session.send('Runtime.callFunctionOn', { objectId: objects.objectId!, functionDeclaration: 'function(){return this.length}' })
    await session.send('Runtime.releaseObjectGroup', { objectGroup })
    const { metrics } = await session.send('Performance.getMetrics')
    return { ports: count.result.value, listeners: metrics.find(m => m.name === 'JSEventListeners')!.value }
  }
  const framePorts: number[] = []
  const urls = new Set<string>()
  let created = 0
  page.on('console', message => {
    const [key, value] = message.text().split(' ')
    if (key === 'frame-ports') framePorts.push(Number(value))
    if (key === 'create-object-url') { created++; urls.add(value) }
    if (key === 'revoke-object-url') assert.ok(urls.delete(value))
  })
  await page.addInitScript(() => {
    if (self === top) return
    const ports = new Set<MessagePort>()
    window.addEventListener('load', () => window.addEventListener('message', () => {
      window.addEventListener('pagehide', () => console.debug('frame-ports', ports.size))
    }, { once: true }))
    window.addEventListener('message', event => ports.add(event.ports[0]), { once: true })
    window.MessageChannel = class extends MessageChannel {
      constructor() { super(); ports.add(this.port1); ports.add(this.port2) }
    }
    const { close } = MessagePort.prototype
    MessagePort.prototype.close = function () { close.call(this); ports.delete(this) }
    const { postMessage } = Worker.prototype
    Worker.prototype.postMessage = function (data, transfer: Transferable[] | StructuredSerializeOptions = []) {
      Reflect.apply(postMessage, this, [data, transfer])
      for (const item of Array.isArray(transfer) ? transfer : transfer.transfer ?? []) {
        if (item instanceof MessagePort) ports.delete(item)
      }
    }
  })
  await page.goto(url)
  await page.waitForFunction(() => !!document.body)
  const before = await resources()
  assert.equal(before.ports, 0)
  async function released() {
    await page.waitForFunction(() => !document.querySelector('iframe'))
    assert.equal(page.workers().length, 0)
    assert.deepEqual(await page.evaluate(() => window.counts().slice(0, 2)), [0, 0])
    assert.equal(urls.size, 0)
    assert.equal(framePorts.length, created)
    assert.equal(framePorts.at(-1), 0, 'unclosed runner ports at pagehide')
    await page.evaluate(() => { Reflect.deleteProperty(window, 'view') })
  }
  const normalExit = []
  for (let i = 0; i < 20; i++) {
    const closed = page.waitForEvent('worker').then(w => w.waitForEvent('close')).then(() => performance.now())
    assert.deepEqual(await start(page, fixture), { tree: shots[0] })
    assert.deepEqual(await page.evaluate(() => window.counts().slice(0, 2)), [2, 1])
    if (!i) {
      const active = await resources()
      log({ active })
      assert.ok(active.listeners > before.listeners && active.ports > 0)
    }
    const at = performance.now()
    await page.evaluate(() => window.view.dispose())
    normalExit.push(await closed - at)
    assert.ok(normalExit[i] >= 0 && normalExit[i] <= 250)
    await released()
  }
  const after = await resources()
  log({ normalExit, before, after, created, framePorts })
  assert.equal(created, 20)
  assert.deepEqual(after, before)

  const download = page.waitForEvent('requestfailed', req => req.url() === url + '/view-worker.js')
  await page.route('**/view-worker.js', () => {}, { times: 1 })
  const started = Date.now()
  assert.equal(await start(page, fixture), 'timeout')
  assert.match((await download).failure()!.errorText, /ABORTED/)
  await released()
  assert.equal(created, 20)
  assert.deepEqual(await page.evaluate(() => window.replies), ['timeout'])
  const timedOut = await page.evaluate(() => window.failedAt)
  const downloadCleanup = Date.now() - timedOut
  log({ stage: 'download', elapsed: timedOut - started, cleanup: downloadCleanup })
  assert.ok(downloadCleanup <= 250)

  for (const [stage, body, reason] of [
    ['load', `self.onmessage = () => console.debug('load')`, 'timeout'],
    ['mount', `self.onmessage = ({ports:[p]}) => { p.onmessage = e => console.debug(e.data.type); p.postMessage({type:'ready'}) }`, 'timeout'],
    ['crash', 'throw Error()', 'compute'],
  ]) {
    await page.route('**/view-worker.js', route => route.fulfill({ contentType: 'text/javascript', body }), { times: 1 })
    const closed = page.waitForEvent('worker').then(w => w.waitForEvent('close')).then(() => Date.now())
    const received = stage === 'crash' ? undefined : page.waitForEvent('console', msg => msg.text() === stage)
    const at = Date.now()
    assert.equal(await start(page, fixture), reason)
    await received
    const { failedAt, mountAt } = await page.evaluate(() => ({ failedAt: window.failedAt, mountAt: window.mountAt }))
    assert.equal(mountAt > 0, stage === 'mount')
    const exit = await closed - failedAt
    await released()
    const cleanup = Date.now() - failedAt
    log({ stage, reason, elapsed: failedAt - at, exit, cleanup })
    assert.ok(exit <= 250 && cleanup <= 250)
    assert.deepEqual(await page.evaluate(() => window.replies), [reason])
  }
  await page.addInitScript(() => {
    if (self !== top) window.Worker = new Proxy(Worker, { construct() { throw Error('unavailable') } })
  })
  assert.equal(await start(page, fixture), 'unsupported')
  await released()
  const constructorCleanup = Date.now() - await page.evaluate(() => window.failedAt)
  assert.ok(constructorCleanup <= 250)
  assert.equal(created, 24)
  const afterFailures = await resources()
  log({ constructorCleanup, afterFailures, created, framePorts: framePorts.slice(20) })
  assert.deepEqual(afterFailures, before)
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
    const recoveredAt = Date.now()
    while (document.querySelector('iframe')) {
      if (performance.now() - recovered > 250) throw Error('frame leak')
      await frame()
    }
    const [ports, listeners, messages] = window.counts().map((v, i) => v - before[i])
    if (ports || listeners || messages !== 3) throw Error('channel mismatch ' + [ports, listeners, messages])
    return { open: ready - start, recovery: recovered - ready, recoveredAt, messages, long: window.tasks.splice(0) }
  }, { context, source: fixture.replace('function update(e){', 'function update(e){throw Error();') })
}

test('isolated computation, failure recovery and teardown', { timeout: 180000 }, async t => {
  const js = (await build({ entryPoints: ['web/views/bridge.ts'], write: false, minify: true, bundle: true, globalName: 'bridge' })).outputFiles[0].text
  const unexpected: string[] = []
  const runtime = readFileSync('dist/view-worker.js')
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/view-worker.js') {
      res.setHeader('Content-Type', 'text/javascript')
      res.setHeader('Cache-Control', 'max-age=60')
      return res.end(runtime)
    }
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
  let cleanup: number | undefined
  log({ browser: browser.version(), cpu: cpus()[0].model, load: loadavg(), perf, real: !!process.env.ARTIFACT_SAMPLES,
    source: rows.map(r => sha(r.output)), host: sha(readFileSync('dist/app.js')), bridge: sha(js), runtime: sha(runtime), cores: cpus().length })
  const widths = [1440, 390, 320, 1360]
  if (process.env.B7_WIDTH) assert.ok(widths.includes(Number(process.env.B7_WIDTH)))
  for (const width of perf ? (process.env.B7_WIDTH ? [Number(process.env.B7_WIDTH)] : widths) : [1440]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500, isMobile: width < 500 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => unexpected.push(e.name))
    let created = 0, revoked = 0
    page.on('console', message => {
      if (message.text().startsWith('create-object-url ')) created++
      if (message.text().startsWith('revoke-object-url ')) revoked++
    })
    let attempts = 0, blocked = 0
    page.on('request', req => {
      if (req.url() === url + '/resource.js') attempts++
      else if (req.url().startsWith('http') && req.url() !== url + '/' && req.url() !== url + '/view-worker.js') unexpected.push('network')
    })
    page.on('requestfailed', req => { if (req.url() === url + '/resource.js') blocked++ })
    page.on('response', res => { if (res.url() === url + '/resource.js') unexpected.push('resource response') })
    await page.addInitScript({ content: `if (self === top) { ${js} window.bridge = bridge }` })
    await page.addInitScript(() => {
      if (self !== top) {
        const { createObjectURL, revokeObjectURL } = URL
        URL.createObjectURL = blob => { const url = createObjectURL(blob); console.debug('create-object-url', url); return url }
        URL.revokeObjectURL = url => { revokeObjectURL(url); console.debug('revoke-object-url', url) }
        return
      }
      window.tasks = []
      new PerformanceObserver(list => window.tasks.push(...list.getEntries().map(e => e.duration))).observe({ type: 'longtask' })
      const ports = new Set<MessagePort>()
      let messages = 0
      const { postMessage, close } = MessagePort.prototype
      MessagePort.prototype.postMessage = function (data) {
        if (data.type === 'mount') window.mountAt = Date.now()
        if (data.type === 'dispose') window.disposedAt = Date.now()
        if (window.closeDuring && data.type === window.closeDuring) {
          window.closeDuring = undefined
          if (data.type !== 'dispose') setTimeout(() => window.view.dispose(), 20)
        }
        messages++
        postMessage.call(this, data, {})
      }
      MessagePort.prototype.close = function () {
        if (!this.onmessage && !this.onmessageerror) ports.delete(this)
        close.call(this)
      }
      window.MessageChannel = class extends MessageChannel {
        constructor() { super(); ports.add(this.port1); ports.add(this.port2) }
      }
      window.counts = () => [ports.size, [...ports].filter(p => p.onmessage || p.onmessageerror).length, messages]
    })
    if (!perf) {
      cleanup = await exercise(page, url)
      await auditExit(page, url)
    }
    if (perf) {
      const session = await page.context().newCDPSession(page)
      for (let round = 0; round < 5; round++) for (const cold of [true, false]) {
        await session.send('Network.setCacheDisabled', { cacheDisabled: cold })
        const results = []
        for (let i = 0; i < 20; i++) {
          if (cold || !i) await page.goto(url)
          const closed = page.waitForEvent('worker').then(worker => worker.waitForEvent('close')).then(() => Date.now())
          const { recoveredAt, ...sample } = await measure(page)
          const exitAfterRecovery = await closed - recoveredAt
          results.push({ ...sample, exitAfterRecovery })
          assert.ok(exitAfterRecovery <= 250)
          assert.equal(page.workers().length, 0)
        }
        log({ width, round, cold, results, unexpected: unexpected.length, created, revoked, workers: page.workers().length })
        assert.equal(created, revoked)
      }
    }
    log({ width, created, revoked, attempts, blocked, unexpected: unexpected.length })
    assert.equal(attempts, blocked)
    assert.equal(attempts, 0)
    assert.ok(created > 0)
    assert.equal(created, revoked)
    await page.close()
  }
  assert.deepEqual(unexpected, [])
  if (cleanup !== undefined) assert.ok(cleanup <= 250, `Worker exit took ${cleanup.toFixed(1)} ms after timeout (budget 250 ms)`)
})
