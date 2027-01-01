import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium, type Locator, type Page } from 'playwright-core'
import { launch } from './fixture.ts'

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
  await shot(page, 'library')
  assert.deepEqual(await app.request('/tasks'), [])
  assert.deepEqual(errors, [])
})
