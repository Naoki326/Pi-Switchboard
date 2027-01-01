import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { chromium, type Page } from 'playwright-core'
import { registerMethods } from '../src/method-catalog.ts'
import { launch } from './fixture.ts'

function catalog(dir: string, version: string) {
  const root = join(dir, 'export-guide')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'SKILL.md'), '---\nname: export-guide\ndescription: 核对导出\ndisable-model-invocation: true\n---\n按需阅读 check.md 或 review.md。')
  writeFileSync(join(root, 'check.md'), '用脚本核对导出行号。')
  writeFileSync(join(root, 'review.md'), '对照原件检查行序。')
  return registerMethods(dir, [
    { kind: 'directory', root, entry: 'SKILL.md', source: 'studio/export', version,
      requirements: { 'check.md': { dependencies: { bun: '1.3.5' } }, 'review.md': {} } },
    { kind: 'single', source: 'studio/proof', version: 'v1',
      markdown: '---\nname: proof\ndescription: 校对\n---\n核对标题。' },
  ])
}

async function capture(page: Page, step: string) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.METHOD_SHOTS) await page.screenshot({ path: join(process.env.METHOD_SHOTS, `${step}-${page.viewportSize()!.width}.png`) })
}

for (const width of [390, 1360]) test(`在技能页核对方法修订和各手册缺口 · ${width}`, { timeout: 30000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const [guide, proof] = catalog(app.dir, 'v1')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, isMobile: width === 390, hasTouch: width === 390 })
  page.setDefaultTimeout(4500)
  await page.goto(`${app.url}/#capabilities`)
  await page.getByRole('button', { name: '技能', exact: true }).click()
  const methods = page.getByRole('region', { name: '专业方法' })
  await methods.getByText(/check.md.*bun 1.3.5/).waitFor()
  const text = await methods.innerText()
  assert.match(text, /export-guide.*完整包.*仅手动/s)
  assert.match(text, /proof.*仅单文件/s)
  for (const method of [guide, proof]) {
    assert.ok(text.includes(method.source))
    assert.ok(text.includes(method.revision.slice(0, 8)))
  }
  assert.ok(!text.includes(app.dir))
  await capture(page, 'capabilities-methods')
})
