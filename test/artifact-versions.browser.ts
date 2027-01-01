import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import test from 'node:test'
import { chromium, type Locator, type Page } from 'playwright-core'
import { launch, serve } from './fixture.ts'
import { body, oldLibrary } from './artifact-version-fixture.ts'
import { sha } from './artifact-baseline.ts'

const output = process.env.ARTIFACT_EVIDENCE || '.scratch/artifact-versions'
mkdirSync(output, { recursive: true })
const shot = (page: Page, name: string) => page.screenshot({ path: join(output, `${page.viewportSize()!.width}-${name}.png`) })

for (const width of [1440, 390]) test(`${width} 首页新建、两页从同版另存，刷新后可回原文`, { timeout: 35000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const touch = width === 390
  const context = await browser.newContext({ viewport: { width, height: touch ? 844 : 960 }, hasTouch: touch })
  context.setDefaultTimeout(4500)
  const press = (link: Locator) => touch ? link.tap() : link.click()
  const details: string[] = []
  const errors: string[] = []
  context.on('page', p => p.on('pageerror', err => errors.push(err.message)))
  const page = await context.newPage()
  context.on('request', r => { if (r.url().includes('/versions/')) details.push(r.url()) })
  await page.goto(app.url)
  await press(page.getByRole('link', { name: '作品', exact: true }))
  await press(page.getByRole('button', { name: '新建文稿' }))
  await page.getByLabel('文稿标题').fill('报价报告')
  const original = '含税价 621 元。\n退出条款以原件为准。'
  await page.getByLabel('文稿正文').fill(original)
  await press(page.getByRole('button', { name: '保存文稿' }))
  const block = page.locator('[data-section="body"] [data-block="text"]')
  await block.waitFor()
  const parent = page.url()
  assert.match(parent, /#artifacts\/[\w-]+\/[\w-]+$/)
  const other = await context.newPage()
  await other.goto(parent)
  async function branch(p: Page, text: string) {
    await press(p.getByRole('button', { name: '从这版另存' }))
    assert.equal(await p.getByLabel('文稿正文').inputValue(), original)
    await p.getByLabel('文稿正文').fill(text)
    await press(p.getByRole('button', { name: '保存候选' }))
    await p.getByText(text, { exact: true }).waitFor()
    assert.notEqual(p.url(), parent)
  }
  await Promise.all([branch(page, '第一种报价 591 元。'), branch(other, '第二种报价 608 元。')])
  await page.reload()
  await press(page.getByRole('link', { name: /原版/ }).first())
  await page.locator(`[data-version-id="${parent.split('/').at(-1)}"]`).waitFor()
  await page.locator('[aria-label="版本记录"] a').nth(2).waitFor()
  assert.equal(page.url(), parent)
  assert.equal(await block.textContent(), original)
  assert.equal(await page.locator('[aria-label="版本记录"] a').count(), 3)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await shot(page, 'original')
  details.length = 0
  await press(page.getByRole('link', { name: '全部作品', exact: true }))
  await page.getByRole('heading', { name: '作品', exact: true }).waitFor()
  await page.getByRole('link', { name: /报价报告/ }).nth(2).waitFor()
  assert.deepEqual(details, [])
  assert.equal(await page.getByRole('group', { name: /报价报告.*3 版/ }).getByRole('link').count(), 3)
  await shot(page, 'library')
  assert.deepEqual(await app.request('/tasks'), [])
  assert.deepEqual(errors, [])
})

test('迁址后从项目打开旧稿，核对附件和原链接，损坏时只报告准确缺口', { timeout: 50000 }, async t => {
  const { dir, project } = await oldLibrary(t)
  renameSync(project, project + '-moved')
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  t.after(() => db.close())
  const file = '原始凭据：621 元。'
  const asset = { id: 'bill', caption: '原价表.txt', mediaType: 'text/plain', relation: 'attachment',
    byteLength: Buffer.byteLength(file), digest: sha(file) }
  const folder = join(dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  const saved = join(folder, asset.digest)
  const manifest = String(db.prepare("SELECT manifest FROM artifacts WHERE runId='report'").get()!.manifest)
  const revised = JSON.stringify({ ...JSON.parse(manifest), assets: [asset] })
  db.prepare("UPDATE artifacts SET manifest=?,digest=? WHERE runId='report'").run(revised, sha(revised))
  db.prepare("INSERT INTO artifact_assets VALUES('report',?,?)").run(asset.id, asset.digest)
  const app = await serve(dir, join(dir, 'pi-config'), true)
  t.after(app.close)
  const own = await app.request('/artifacts', { requestId: 'own', title: '报价报告', text: '我的独立报告' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const width of [1440, 390]) {
    writeFileSync(saved, file)
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 960 }, hasTouch: width === 390 })
    page.setDefaultTimeout(5000)
    await page.goto(app.url + '/#project/1')
    await page.getByRole('link', { name: '作品', exact: true }).click()
    const entry = page.getByRole('link', { name: /报价报告.*方乔/ })
    await entry.waitFor()
    assert.equal(await page.getByRole('link', { name: /报价报告.*我/ }).count(), 0)
    await shot(page, 'project')
    await entry.click()
    const original = page.locator('[data-block="amount"]')
    await original.waitFor()
    assert.equal(await original.textContent(), body)
    const versionUrl = page.url()
    const download = page.waitForEvent('download')
    await page.getByRole('link', { name: /下载.*原价表/ }).click()
    assert.equal(readFileSync(await (await download).path(), 'utf8'), file)
    await page.getByRole('link', { name: '原工作记录' }).click()
    await page.getByRole('button', { name: '阅读全文' }).click()
    const old = page.locator('.art-reader .art-body [data-block="amount"] .art-text')
    await old.waitFor()
    assert.equal(sha((await old.textContent())!), sha(body))
    await page.goto(app.url + '/#artifacts/project/none')
    await page.getByRole('link', { name: /报价报告.*我/ }).click()
    await page.getByText('我的独立报告').waitFor()
    assert.ok(page.url().endsWith(own.versionId))
    renameSync(saved, saved + '-lost')
    await page.goto(versionUrl)
    await page.getByText(/附件.*原价表.*缺失/).waitFor()
    await shot(page, 'missing-attachment')
    assert.equal(await page.getByRole('button', { name: '从这版另存' }).count(), 0)
    db.exec("UPDATE artifacts SET manifest='{}' WHERE runId='report'")
    await page.reload()
    await page.getByText(/作品清单缺失/).waitFor()
    await shot(page, 'broken-manifest')
    assert.equal(await original.count(), 0)
    db.prepare("UPDATE artifacts SET manifest=? WHERE runId='report'").run(revised)
    await page.close()
  }
  assert.equal(existsSync(project), false)
})
