import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { sha } from './artifact-baseline.ts'
import { rehearsal, type Delivery } from './artifact-projects.ts'

const output = '.scratch/journey'
const fingerprint = () => Object.fromEntries(readdirSync('dist').sort().map(name => [name, sha(readFileSync(join('dist', name)))]))
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })

async function offline(browser: Browser, record: Delivery, label: string) {
  const path = join(output, label + '.html')
  const response = await fetch(record.api + '/export', { signal: AbortSignal.timeout(45000) })
  assert.equal(response.status, 200)
  const html = Buffer.from(await response.arrayBuffer())
  writeFileSync(path, html)
  const context = await browser.newContext({ offline: true, javaScriptEnabled: false })
  try {
    const page = await context.newPage()
    await page.goto(pathToFileURL(path).href)
    assert.equal(await page.locator('script,iframe').count(), 0)
    assert.equal(await page.locator('main section').count(), record.draft.sections.length)
    const files = await page.locator('[download]').evaluateAll(links => links.map(a => (a as HTMLAnchorElement).download))
    assert.equal(files.length, record.draft.assets.length + 3)
    const bytes = async (name: string) => {
      assert.ok(/^[a-zA-Z0-9.-]+$/.test(name))
      const src = await page.locator('[download="' + name + '"]').getAttribute('href')
      assert.ok(src?.startsWith('data:application/octet-stream;base64,'))
      return Buffer.from(src!.split(',')[1], 'base64')
    }
    const manifest = JSON.parse((await bytes('manifest.json')).toString())
    assert.equal(manifest.runId, record.id)
    assert.equal(sha(await bytes('original.json')), record.digest)
    assert.equal(manifest.assets.length, record.draft.assets.length)
    for (const asset of record.draft.assets) {
      const entry = manifest.assets.find((e: {id:string}) => e.id === asset.id)
      assert.equal(sha(await bytes(entry.filename)), asset.digest)
    }
    console.log('offline', label, record.digest, manifest.assets.length, html.length)
  } finally { await context.close() }
}

async function reader(browser: Browser, width: number, record: Delivery, name: string) {
  const touch = width < 500
  const page = await browser.newPage({ viewport: { width, height: touch ? 844 : 960 }, hasTouch: touch })
  page.setDefaultTimeout(7000)
  const errors: string[] = [], images = new Set<string>()
  page.on('pageerror', e => errors.push(e.name))
  page.on('request', req => {
    const path = new URL(req.url()).pathname
    if (path.includes('/assets/')) images.add(path.split('/').at(-1)!)
  })
  const press = (el: Locator) => touch ? el.tap() : el.click()
  const dialog = page.locator('.art-reader')
  const main = dialog.locator('.art-page[aria-label="正在阅读"]')
  const view = main.locator('.view-surface')
  const tab = (text: string) => button(main.locator('.reader-views'), text)
  const choose = (text: string) => press(button(view, text))
  const shot = async (state: string) => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await page.screenshot({ path: join(output, name + '-' + width + '-' + state + '.png') })
  }
  const open = async () => {
    await page.goto(record.url)
    await press(page.locator('.art-site').getByText('打开阅览器'))
    await main.locator('.art-body [data-block]').first().waitFor()
    for (const label of ['正文','摘要','导图']) assert.ok(await tab(label).isVisible())
  }
  async function plugin() {
    const [v] = await record.views()
    await press(tab(v.name))
    await view.waitFor()
    assert.ok(images.size < record.draft.assets.length, '首开不应取回全部素材')
  }
  async function core() {
    await press(tab('摘要'))
    await main.locator('.reader-excerpt').first().waitFor()
    await press(tab('导图'))
    await main.locator('.mm-root').waitFor()
    await press(tab('正文'))
    await main.locator('.art-body:not([hidden])').waitFor()
  }
  async function close() {
    assert.deepEqual(errors, [])
    await page.close()
  }
  await open()
  return { page, dialog, main, view, press, choose, tab, shot, core, close, plugin }
}

async function decoded(view: Locator, count: number) {
  const media = view.locator('.vs-media')
  await media.first().waitFor()
  assert.equal(await media.count(), count)
  for (const cell of await media.all()) {
    await cell.scrollIntoViewIfNeeded()
    await cell.locator('img').evaluate(async img => { if (!(img instanceof HTMLImageElement)) throw Error('图片缺失'); await img.decode(); if (!img.naturalWidth) throw Error('未解码') })
  }
}

test('同一宿主：两项独立交付、原位换包、双稿定位、撤包及离线重读', { timeout: 280000 }, async t => {
  const n = process.env.DIRECTOR_PROJECT, s = process.env.SOFTWARE_PROJECT
  assert.ok(n && s, '请指定 DIRECTOR_PROJECT 和 SOFTWARE_PROJECT 两个已生成演练资料的项目副本')
  mkdirSync(output, { recursive: true })
  const hash = fingerprint()
  const { project, app } = await rehearsal(t)
  const director = await project(n, app.project), software = await project(s, app.second)
  director.install(join(n,'.scratch/v1'))
  software.install(join(s,'.scratch/v1'))
  const raw = await director.deliver('.scratch/n0-old.json')
  const delta = await director.deliver('.scratch/n0-new.json')
  const old = await director.deliver('.scratch/n1-old.json')
  const latest = await director.deliver('.scratch/n1-new.json')
  const hall = await software.deliver('.scratch/s.json')
  assert.deepEqual(await raw.views(), [])
  assert.deepEqual(await delta.views(), [])
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const records = { raw, delta, old, latest, hall }
  for (const [key, record] of Object.entries(records)) console.log(key, record.digest, record.draft.assets.length)
  for (const [key, record, owner, root, focus] of [
    ['hall', hall, software, s, '行走途中'], ['new', latest, director, n, '第 12 镜'],
  ] as const) {
    const [first] = await record.views()
    const ui = await reader(browser, 390, record, key)
    await ui.plugin()
    await ui.choose(focus)
    const selected = button(ui.view, focus)
    await ui.view.locator('button[aria-pressed="true"]').filter({hasText:focus}).waitFor()
    await ui.shot('v1')
    await owner.publish(root)
    const [next] = await record.views()
    console.log('upgrade', key, first.version, next.version)
    assert.equal(next.id, first.id)
    assert.notEqual(next.version, first.version)
    assert.notEqual(next.digest, first.digest)
    const reload = button(ui.main, '重新加载视图')
    const feature = button(ui.view, key === 'hall' ? '双端对照' : '下一格')
    await reload.waitFor()
    assert.equal(await selected.getAttribute('aria-pressed'), 'true')
    assert.equal(await feature.count(), 0)
    await ui.press(reload)
    await feature.waitFor()
    await ui.view.locator('button[aria-pressed="true"]').filter({hasText:focus}).waitFor()
    await ui.shot('v2')
    for (const [base, expected, upgraded] of [[join(root, '.scratch/v1'), first, false], [root, next, true]] as const) {
      const active = ui.page.workers()
      assert.equal(active.length, 1)
      await owner.publish(base)
      assert.deepEqual(await record.views(), [expected])
      await reload.waitFor()
      assert.equal(await feature.count(), upgraded ? 0 : 1)
      assert.equal(await selected.getAttribute('aria-pressed'), 'true')
      const closed = active[0].waitForEvent('close')
      await ui.press(reload)
      await closed
      await ui.view.locator('button[aria-pressed="true"]').filter({ hasText: focus }).waitFor()
      assert.equal(await feature.count(), upgraded ? 1 : 0)
      assert.equal(ui.page.workers().length, 1)
      await ui.shot(upgraded ? 'restored' : 'rollback')
      console.log('reload', key, expected.version)
    }
    if (key === 'hall') {
      await ui.choose('手机')
      await ui.view.locator('button[aria-pressed="true"]').filter({hasText:/^手机$/}).waitFor()
      await decoded(ui.view,1)
    } else {
      await ui.choose('下一格')
      await ui.view.locator('button[aria-pressed="true"]').filter({hasText:/^第 2 格$/}).waitFor()
    }
    await ui.close()
  }
  for (const width of [1440,390,320,1360]) {
    const plain = await reader(browser, width, width > 500 ? raw : delta, 'n0')
    await plain.core()
    await plain.shot('body')
    await plain.close()
    const dev = await reader(browser, width, hall, 'software')
    await dev.plugin()
    for (const scene of ['休息','出发','行走途中','到位','详情']) {
      await dev.choose(scene)
      await dev.view.getByText(scene + ' · 桌面', { exact:true }).waitFor()
      await decoded(dev.view, 2)
      if (scene === '行走途中') await dev.shot('walk')
    }
    for (const file of ['源码','测试文件']) {
      await dev.choose(file)
      const sectionId = file === '源码' ? 'source' : 'tests'
      await dev.dialog.locator('.art-actions[data-section="' + sectionId + '"]').waitFor()
      const symbol = dev.view.getByRole('button', { name: / · L(?:[2-9]|\d{2,})$/ }).first()
      const line = Number((await symbol.innerText()).split(' · L').at(-1))
      assert.ok(line > 1)
      await dev.press(symbol)
      const selected = dev.view.locator('.vs-code [aria-current]').getByRole('button', {name:'第 ' + line + ' 行',exact:true})
      await selected.waitFor()
      assert.ok(await selected.evaluate(el => {
        const area = el.closest('.vs-code')!.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        return box.top >= area.top && box.bottom <= area.bottom
      }), '代码区未显示目标行')
      await selected.scrollIntoViewIfNeeded()
      await dev.shot(sectionId)
      if (width === 390 && sectionId === 'tests') {
        await dev.press(dev.dialog.getByRole('button',{name:/追问这份/}))
        const form = dev.page.getByRole('dialog',{name:'向核对员追问'})
        await form.getByLabel('追问内容').fill('这项测试对应什么行为？')
        await dev.press(button(form,'发送追问'))
        await dev.page.locator('.mail-question').filter({hasText:'这项测试对应什么行为？'}).waitFor()
        const [mail] = await app.request('/mail')
        assert.equal(mail.anchor.runId,hall.id)
        assert.equal(mail.anchor.sectionId,sectionId)
        assert.equal(mail.anchor.blockId,'body')
        assert.deepEqual(mail.anchor.range,{kind:'code',startLine:line,endLine:line})
      }
    }
    await dev.close()
    const cut = await reader(browser, width, latest, 'director')
    await cut.plugin()
    await cut.choose('第 12 镜')
    await cut.view.locator('button[aria-pressed="true"]').filter({hasText:/^第 12 镜$/}).waitFor()
    await cut.choose('第 2 格')
    await cut.view.locator('button[aria-pressed="true"]').filter({hasText:/^第 2 格$/}).waitFor()
    await decoded(cut.view, 1)
    await cut.shot('frame')
    await cut.choose('平铺')
    await cut.view.locator('.vs-media').nth(1).waitFor()
    await cut.shot('tiles')
    await cut.dialog.getByLabel('对照版本').selectOption(old.id)
    const side = cut.dialog.locator('.art-page[aria-label="对照"]')
    await cut.press(button(side, '导演审片室'))
    await cut.press(button(side, '第 12 镜'))
    const line = (r: Delivery) => (r.draft.sections[11].blocks.find(b => b.id === 'text') as {text:string}).text
    for (const [pane, version] of [[cut.main,latest],[side,old]] as const) {
      await pane.locator('.view-surface').getByText(line(version), { exact:true }).waitFor({ state: 'attached' })
    }
    await cut.shot('compare')
    await cut.press(button(cut.dialog, '关闭副窗'))
    await cut.choose('第 13 镜')
    await cut.dialog.locator('.art-actions[data-section="shot13"]').waitFor()
    if (width === 390) {
      await cut.press(cut.dialog.getByRole('button',{name:/追问这份/}))
      const form = cut.page.getByRole('dialog',{name:'向核对员追问'})
      await form.getByLabel('追问内容').fill('末镜依据是什么？')
      await cut.press(button(form,'发送追问'))
      await cut.page.locator('.mail-question').filter({hasText:'末镜依据是什么？'}).waitFor()
      const [mail] = await app.request('/mail')
      assert.equal(mail.anchor.runId, latest.id)
      assert.equal(mail.anchor.sectionId, 'shot13')
      await cut.shot('mail')
    }
    await cut.close()
    console.log('width', width)
  }
  for (const [owner, record, key] of [[software,hall,'software'],[director,latest,'director']] as const) {
    const ui = await reader(browser,390,record,key)
    await ui.plugin()
    owner.withdraw()
    await owner.publish()
    await ui.main.getByText(/已撤下/).waitFor()
    await ui.page.waitForFunction(() => !document.querySelector('iframe'))
    assert.equal(ui.page.workers().length,0)
    await ui.shot('removed')
    await ui.core()
    await ui.close()
  }
  for (const [key, record] of Object.entries(records)) {
    assert.deepEqual(await record.views(), [])
    await offline(browser,record,key)
  }
  assert.deepEqual(fingerprint(), hash)
  console.log('host', sha(JSON.stringify(hash)))
})
