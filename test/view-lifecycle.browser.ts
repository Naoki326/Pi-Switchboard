import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { recordViews } from '../src/artifacts/catalog.ts'
import { samples, sha } from './artifact-baseline.ts'
import { catalogFixture, sample } from './artifact-catalog-fixture.ts'
import { launch } from './fixture.ts'

function pack(id: string, version = '1.0.0') {
  const pkg = sample(id, version)
  pkg.module = Buffer.from(`let c, state = '可操作';
    function render(selection) { return {tree:{kind:'stack',key:'root',children:[
      {kind:'button',key:'jump',label:state}, {kind:'button',key:'bad',label:'非法树'},
      {kind:'button',key:'crash',label:'崩溃'}, {kind:'text',key:'revision',text:'${version}'}
    ]},selection} }
    export function mount(context){ c=context;
      if(c.projection.data.length!==30000 || c.sections[0].blocks[0].text.length!==c.projection.size) throw Error();
      return render() }
    export function update(e){
      if(e.key==='bad')return {tree:{kind:'html',key:'bad'}};
      if(e.key==='crash')throw Error();
      if(e.type==='focus')state='聚焦'+e.target.range.startLine;
      return render(e.key==='jump'?c.anchors[1]:undefined)
    }
    export function dispose(){}`)
  pkg.pin.digest = pkg.manifest.digest = sha(pkg.module)
  return pkg
}

async function fixture(t: TestContext, boot = launch) {
  const app = await boot()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const publish = async (...packs: ReturnType<typeof sample>[]) => {
    const { id } = start(packs)
    await recordViews(db, app.dir, id, 'project')
    return id
  }
  const id = await publish(pack('first'))
  const text = samples()[0].output
  const bytes = Buffer.from(JSON.stringify({ data: '页'.repeat(30000), size: text.length }))
  const dir = join(app.dir, 'artifacts', '1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, sha(bytes)), bytes)
  const asset = { id: 'data', caption: '定位表', relation: 'work', mediaType: 'application/json', digest: sha(bytes), byteLength: bytes.length }
  const manifest = JSON.stringify({ formatVersion: 1, title: '编审演练', assets: [asset], sections: [
    { id: 's', title: '稿件', blocks: [{ id: 'body', kind: 'text', text }] },
    { id: 'code', title: '定位', blocks: [{ id: 'ts', kind: 'code', text: 'one\ntwo\nthree' }] },
    { id: 'extra', title: '未覆盖', blocks: [{ id: 'other', kind: 'text', text: '通用段落' }] },
  ], projections: [{ schema: 'sample', schemaVersion: 1, anchors: [{ sectionId: 's' },
    { sectionId: 'code', blockId: 'ts', range: { kind: 'code', startLine: 2, endLine: 2 } }], dataRef: { assetId: 'data' } }] })
  db.prepare('UPDATE artifacts SET manifest=?,digest=? WHERE runId=?').run(manifest, sha(manifest), id)
  db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run(id, asset.id, asset.digest)
  return { app, db, id, text, publish, manifest, dir, asset }
}

const perf = process.env.AR18_B7

test('缺少 Symbol.dispose 的浏览器仍可挂载、选择和释放视图', { timeout: 30000, skip: !!perf }, async t => {
  const { app, id } = await fixture(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
  page.setDefaultTimeout(5000)
  const legacy = `{
    const Native = self.Symbol
    self.Symbol = Native.bind(null)
    for (const key of Object.getOwnPropertyNames(Native)) {
      if (key !== 'dispose' && !(key in self.Symbol)) Object.defineProperty(self.Symbol, key, Object.getOwnPropertyDescriptor(Native, key))
    }
    if (Symbol.dispose) throw Error('requires missing Symbol.dispose')
  }\n`
  let runtimes = 0
  await page.route('**/view-worker.js', async route => {
    const response = await route.fetch()
    runtimes++
    await route.fulfill({ response, body: legacy + await response.text() })
  })
  await page.goto(app.url + '/#desk/1/' + id)
  await page.locator('.art-site').getByText('打开阅览器').tap()
  await page.locator('.reader-views').getByText('first', { exact: true }).tap()
  await page.locator('.view-surface').getByText('可操作').tap()
  await page.locator('.art-actions[data-section=code]').waitFor()
  assert.equal(runtimes, 1)
  assert.equal(page.workers().length, 1)
  const closed = page.workers()[0].waitForEvent('close')
  await page.getByRole('button', { name: '关闭阅览器', exact: true }).tap()
  await closed
  await page.locator('iframe').waitFor({ state: 'detached' })
  assert.equal(page.workers().length, 0)
})

test('真实目录、分页投影、主副窗定位、故障与撤除', { timeout: perf ? 900000 : 180000 }, async t => {
  const { app, db, id, text, publish, manifest, dir, asset } = await fixture(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const hash = () => sha(readFileSync('dist/app.js'))
  const before = hash()
  const previous = perf && process.env.ARTIFACT_VIEW_BASE
  let reference: { url: string; hash: string } | undefined
  if (previous) {
    const old = await import(pathToFileURL(join(previous, 'test/fixture.ts')).href)
    const cwd = process.cwd()
    try {
      process.chdir(previous)
      const base = await fixture(t, old.launch)
      reference = { url: base.app.url + '/#desk/1/' + base.id, hash: hash() }
    } finally { process.chdir(cwd) }
    assert.notEqual(reference.hash, before)
  }
  const log = '.scratch/ar18-' + Date.now() + '.jsonl'
  if (perf) {
    mkdirSync('.scratch', { recursive: true })
    console.log(log, browser.version())
  }
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    const requests: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', r => { if (/view-worker|ProjectView-|artifact\/views\b/.test(r.url()) || r.method() !== 'GET') requests.push(r.method()) })
    let urls = 0
    if (!perf && width === 1440) {
      page.on('console', message => {
        if (message.text() === 'created-url') urls++
        if (message.text() === 'released-url') urls--
      })
      await page.addInitScript(() => {
        if (self !== top) {
          const { createObjectURL, revokeObjectURL } = URL
          URL.createObjectURL = blob => { console.debug('created-url'); return createObjectURL(blob) }
          URL.revokeObjectURL = url => { console.debug('released-url'); revokeObjectURL(url) }
          return
        }
        const ports = new Set<MessagePort>()
        const listeners = new Set<EventListenerOrEventListenerObject>()
        const close = MessagePort.prototype.close
        MessagePort.prototype.close = function () {
          if (!this.onmessage && !this.onmessageerror) ports.delete(this)
          close.call(this)
        }
        window.MessageChannel = class extends MessageChannel {
          constructor() { super(); ports.add(this.port1); ports.add(this.port2) }
        }
        for (const op of ['addEventListener', 'removeEventListener'] as const) {
          const original = EventTarget.prototype[op]
          Object.defineProperty(EventTarget.prototype, op, { configurable: true, value: function (this: EventTarget, ...args: Parameters<typeof original>) {
            if (this instanceof HTMLElement && this.matches('.art-page') && args[0] === 'scroll' && args[1]) {
              if (op === 'addEventListener') listeners.add(args[1]); else listeners.delete(args[1])
            }
            Reflect.apply(original, this, args)
          } })
        }
        Object.assign(window, { live: () => [ports.size, listeners.size] })
      })
    }
    await page.goto(app.url + '/#desk/1/' + id)
    const reader = page.locator('.art-reader')
    const main = reader.locator('.art-page').first(), side = reader.locator('.art-page').last()
    const button = (name: string) => reader.getByRole('button', { name, exact: true })
    const open = () => page.locator('.art-site').getByText('打开阅览器').click()
    await open()
    await button('first').waitFor()
    assert.deepEqual(requests, [])
    assert.equal(await main.locator('[data-block="body"] .art-text').textContent(), text)
    if (perf) {
      const { measure } = await import('./view-lifecycle-b7.ts')
      const sides = [{ page, hash: before, label: 'candidate' }]
      if (reference) {
        const other = await browser.newPage({ viewport: page.viewportSize(), hasTouch: width < 500 })
        other.setDefaultTimeout(5000)
        await other.goto(reference.url)
        await other.locator('.art-site').getByText('打开阅览器').click()
        await other.locator('.art-reader').getByRole('button', { name: 'first', exact: true }).waitFor()
        assert.equal(await other.locator('[data-block="body"] .art-text').textContent(), text)
        sides.push({ page: other, hash: reference.hash, label: 'base' })
      }
      await measure(sides, width, log)
      assert.deepEqual(errors, [])
      for (const side of sides) await side.page.close()
      continue
    }
    const actions = reader.locator('.art-actions')
    await main.locator('[data-block="other"]').getByText('选中此段').click()
    assert.equal(await actions.getAttribute('data-section'), 'extra')
    await button('first').click()
    await button('可操作').or(main.getByText(/未覆盖这个片段/)).waitFor()
    assert.equal(await main.getByText(/未覆盖这个片段/).count(), 0, '显式打开不应重放未覆盖的旧选段')
    assert.equal(await actions.getAttribute('data-section'), null)
    await button('副窗').click()
    if (width < 500) await button('主窗 · 项目视图').click()
    await main.getByText('可操作').click()
    if (width < 500) await button('副窗 · 正文').click()
    await side.locator('[data-source-line="2"][data-located]').waitFor()
    await side.getByLabel('搜索正文').fill('two')
    await side.getByLabel('搜索正文').press('Enter')
    if (width < 500) await button('主窗 · 项目视图').click()
    await main.getByText('聚焦2').waitFor()
    await button('关闭副窗').click()
    await button('非法树').click()
    await main.getByText(/无效画布/).waitFor()
    await main.locator('.art-body:not([hidden])').waitFor()
    await button('first').click()
    await button('崩溃').click()
    await main.getByText(/不可用，已返回/).waitFor()
    await button('first').click()
    await main.locator('.view-surface').waitFor()
    if (width < 500) await main.getByLabel('跳转到章节').selectOption({ label: '未覆盖' })
    else await main.locator('.art-index').getByText('未覆盖').click()
    await main.getByText(/未覆盖这个片段/).waitFor()
    await main.locator('[data-section="extra"][data-located]').waitFor()
    await button('关闭阅览器').click()
    await page.waitForFunction(() => !document.querySelector('iframe'))
    if (width === 1440) {
      await open()
      const counts = () => page.evaluate(() => Reflect.get(window, 'live')())
      const baseline = await counts()
      for (let i = 0; i < 20; i++) {
        await button('first').click()
        await button('可操作').waitFor()
        const workers = page.workers()
        assert.equal(workers.length, 1)
        const closed = workers[0].waitForEvent('close', { timeout: 1500 }).then(() => Date.now())
        const start = await button('正文').evaluate(el => {
          if (!(el instanceof HTMLButtonElement)) throw Error('正文入口失效')
          const time = Date.now()
          el.click()
          return time
        })
        const [exit, removed] = await Promise.all([closed, page.waitForFunction(() => !document.querySelector('iframe') && Date.now())])
        const elapsed = Math.max(exit, Number(await removed.jsonValue())) - start
        assert.ok(elapsed <= 250, '关窗至 Worker 及 iframe 清退耗时 ' + elapsed)
      }
      assert.deepEqual(await counts(), baseline)
      assert.equal(page.workers().length, 0)
      assert.equal(urls, 0)
      await page.route('**/view-worker.js', async route => {
        await new Promise(resolve => setTimeout(resolve, 3400))
        await route.abort().catch(() => {})
      }, { times: 1 })
      const elapsed = await button('first').evaluate(async button => {
        const begin = performance.now()
        if (!(button instanceof HTMLButtonElement)) throw Error('视图入口失效')
        button.click()
        while (performance.now() - begin < 4500) {
          await new Promise(requestAnimationFrame)
          const input = document.querySelector<HTMLInputElement>('.art-body:not([hidden]) input')
          if (input && document.querySelector('.art-column')?.textContent?.includes('视图超时')) {
            input.focus()
            if (document.activeElement === input) return performance.now() - begin
          }
        }
        throw Error('正文未恢复')
      })
      console.log({ elapsed, urls, workers: page.workers().length })
      assert.ok(elapsed <= 3250)
    }
    if (width === 320) {
      await open()
      await button('first').click()
      await button('可操作').waitFor()
      const reload = button('重新加载视图')
      assert.equal(await reload.count(), 0)
      await publish(pack('first', '2.0.0'))
      await reload.waitFor()
      await main.getByText('1.0.0', { exact: true }).waitFor()
      await button('可操作').tap()
      await reader.locator('.art-actions[data-section="code"]').waitFor()
      await reload.tap()
      await main.getByText('2.0.0', { exact: true }).waitFor()
      await button('聚焦2').waitFor()
      assert.equal(await reload.count(), 0)
      await button('正文').click()
      await button('first').click()
      await main.getByText('2.0.0', { exact: true }).waitFor()
      await button('聚焦2').waitFor()
      await publish()
      await main.getByText(/已撤下/).waitFor()
      await publish(pack('second'))
      await page.reload()
      await open()
      await button('second').click()
      await button('可操作').waitFor()
      await button('正文').click()
      assert.equal(await main.locator('[data-block="body"] .art-text').textContent(), text)
    }
    assert.deepEqual(errors, [])
    assert.ok(!requests.some(m => m !== 'GET'))
    await page.close()
  }
  assert.equal(hash(), before)
  assert.equal(db.prepare('SELECT manifest FROM artifacts WHERE runId=?').get(id)?.manifest, manifest)
  assert.equal(sha(readFileSync(join(dir, asset.digest))), asset.digest)
})

test('多投影按当前窗重载、退版并释放旧实例', { timeout: 60000, skip: !!process.env.AR18_B7 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  async function publish(version: string) {
    const pkg = sample('dual', version)
    pkg.module = Buffer.from(`let anchor, focused = '';
      function render(selection) { return {tree:{kind:'button',key:'select',
        label:'${version} '+anchor.sectionId+focused}, selection} }
      export function mount(c){ anchor=c.anchors[0]; return render() }
      export function update(e){
        if(e.type==='focus')focused=' 聚焦';
        return render(e.type==='select'?anchor:undefined)
      }
      export function dispose(){}`)
    pkg.pin.digest = pkg.manifest.digest = sha(pkg.module)
    const { id } = start([pkg])
    await recordViews(db, app.dir, id, 'project')
    return id
  }
  const id = await publish('1.0.0')
  const sections = ['a', 'b'].map(id => ({ id, title: id, blocks: [{ id: 'text-' + id, kind: 'text', text: id }] }))
  const manifest = JSON.stringify({ formatVersion: 1, title: '双投影', assets: [], sections,
    projections: sections.map(({ id }) => ({ schema: 'sample', schemaVersion: 1, anchors: [{ sectionId: id }],
      dataRef: { sectionId: id, blockId: 'text-' + id } })) })
  db.prepare('UPDATE artifacts SET manifest=?,digest=? WHERE runId=?').run(manifest, sha(manifest), id)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  page.setDefaultTimeout(6000)
  const requests: string[] = []
  page.on('request', r => { if (r.url().includes('/artifact/views')) requests.push(r.url()) })
  await page.goto(app.url + '/#desk/1/' + id)
  await page.locator('.art-site').getByText('打开阅览器').click()
  const reader = page.locator('.art-reader')
  const button = (name: string) => reader.getByRole('button', { name, exact: true })
  const selector = reader.getByRole('combobox', { name: '项目视图' })
  const actions = reader.locator('.art-actions')
  await selector.waitFor()
  assert.deepEqual(requests, [])
  await selector.selectOption({ label: 'dual · 1' })
  await button('1.0.0 a').click()
  await reader.locator('.art-actions[data-section="a"]').waitFor()
  await selector.selectOption({ label: 'dual · 2' })
  await button('1.0.0 b').waitFor()
  assert.equal(await actions.getAttribute('data-section'), null)
  const reload = button('重新加载视图')
  for (const [from, to] of [['1.0.0', '2.0.0'], ['2.0.0', '1.0.0']]) {
    assert.equal(await reload.count(), 0)
    await publish(to)
    await reload.waitFor()
    assert.equal(page.workers().length, 1)
    const closed = page.workers()[0].waitForEvent('close')
    if (from === '1.0.0') await button(from + ' b').click()
    else await button(from + ' b 聚焦').waitFor()
    await reader.locator('.art-actions[data-section="b"]').waitFor()
    const loading = page.waitForRequest(r => r.url().includes('/artifact/views/dual?'))
    await reload.click()
    await loading
    assert.equal(await actions.getAttribute('data-section'), 'b')
    await closed
    await button(to + ' b 聚焦').waitFor()
    assert.equal(await actions.getAttribute('data-section'), 'b')
    assert.equal(page.workers().length, 1)
    assert.equal(await page.locator('iframe').count(), 1)
  }
  const count = requests.length
  await reader.locator('.art-index').getByText('a', { exact: true }).click()
  await reader.getByText(/未覆盖这个片段/).waitFor()
  await reader.locator('[data-section="a"][data-located]').waitFor()
  await page.waitForFunction(() => !document.querySelector('iframe'))
  await page.waitForTimeout(2200)
  assert.equal(requests.length, count)
  assert.equal(page.workers().length, 0)
})
