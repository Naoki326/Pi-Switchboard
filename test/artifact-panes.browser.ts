import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { baseline } from './artifact-baseline.ts'
import { primaryAnchor, startSession, transition } from '../web/reader/session.ts'

test('只有显式选择绑定片段，迟到的旧窗选择无效，跨版不猜对应关系', () => {
  const chosen = { runId: 'first', sectionId: 'intro' }
  const main = transition(startSession('first'), { type: 'select', slot: 0, anchor: chosen })
  const open = transition(main, { type: 'compare', runId: 'first' })
  const anchor = { runId: 'first', sectionId: 'pause' }
  const linked = transition(open, { type: 'select', slot: 1, anchor, reveal: true })
  assert.deepEqual(linked.main.target, anchor)
  assert.deepEqual(primaryAnchor(linked), chosen)
  assert.deepEqual(primaryAnchor(transition(linked, { type: 'swap' })), anchor)
  assert.equal(linked.layout, 'main')
  const side = transition(linked, { type: 'compare', runId: 'second' })
  assert.equal(side.side?.target, undefined)
  assert.equal(transition(side, { type: 'select', slot: 1, anchor }), side)
  assert.deepEqual(primaryAnchor(side), chosen)
  assert.equal(primaryAnchor(transition(side, { type: 'swap' })), undefined)
  const other = { runId: 'second', sectionId: 'end' }
  const both = transition(side, { type: 'select', slot: 1, anchor: other })
  assert.deepEqual(primaryAnchor(both), chosen)
  const swapped = transition(both, { type: 'swap' })
  assert.deepEqual(primaryAnchor(swapped), other)
  assert.equal(swapped.main.runId, 'second')
  assert.deepEqual(transition(swapped, { type: 'swap' }), both)
})

test('同版导图和摘要定位不抢正文，跨版保留两窗与列表来源', async t => {
  const app = await baseline()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const [, old, latest] = app.rows
  mkdirSync('.scratch/panes', { recursive: true })
  for (const width of [1440, 390, 320]) await t.test(`${width}px`, async t => {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
    t.after(() => page.close())
    page.setDefaultTimeout(4000)
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const main = reader.getByRole('region', { name: '正在阅读' })
    const side = reader.getByRole('region', { name: '对照' })
    const button = (name: string) => reader.getByRole('button', { name, exact: true }).click()
    const open = () => page.locator('.art-site').getByText('打开阅览器').click()
    await page.goto(app.url + '/#desk/1/report')
    await open()
    if (width === 1440) {
      await button('验证结果')
      await button('思维导图')
      const map = page.getByRole('dialog', { name: '成果思维导图' })
      await map.getByRole('region', { name: '节点说明' }).getByText('验证结果', { exact: true }).first().waitFor()
      await map.getByLabel('关闭思维导图').click()
      await button('摘要')
      await button('核对资料')
      assert.equal(await reader.getByRole('button', { name: '摘要', exact: true }).getAttribute('aria-pressed'), 'true')
      await button('正文')
    }
    const anchor = await reader.locator('.art-actions').getAttribute('data-section')
    await button('副窗')
    await side.getByRole('region', { name: '成果思维导图' }).waitFor()
    await page.screenshot({ path: '.scratch/panes/' + width + '-linked.png' })
    await side.getByText('摘要', { exact: true }).click()
    await side.locator('.reader-excerpt').first().click()
    await main.locator('.art-body [data-located]').first().waitFor()
    assert.equal(await reader.locator('.art-actions').getAttribute('data-section'), anchor)
    await main.evaluate(el => el.scrollTop = 330)
    if (width < 500) {
      await button('副窗 · 摘要')
      await button('主窗 · 正文')
      assert.equal(await main.evaluate(el => el.scrollTop), 330)
      await button('上下')
    }
    await side.locator('.reader-excerpt').first().waitFor()
    assert.equal(await reader.locator('.art-actions').getAttribute('data-section'), anchor)
    await button('关闭阅览器')
    await page.goto(app.url + '/#desk')
    const row = page.getByRole('link').filter({ hasText: '样本 8' })
    await row.click()
    await open()
    await reader.getByLabel('对照版本').selectOption(old.id)
    await side.locator('article').first().waitFor()
    assert.equal(await main.getAttribute('data-run'), latest.id)
    if (app.real) {
      for (const [pane, row] of [[main, latest], [side, old]] as const) {
        const text = JSON.parse(row.output).play[11]
        const input = pane.getByLabel('搜索正文')
        await input.fill(text)
        await input.press('Enter')
        await pane.locator('[data-located]').filter({ hasText: text }).first().waitFor()
      }
    }
    await page.screenshot({ path: '.scratch/panes/' + width + '-compare.png' })
    await main.evaluate(el => el.scrollTop = 190)
    await side.evaluate(el => el.scrollTop = 110)
    await button('互换主副窗')
    assert.equal(await main.getAttribute('data-run'), old.id)
    assert.equal(await side.getAttribute('data-run'), latest.id)
    if (app.real) {
      assert.equal(await main.evaluate(el => el.scrollTop), 110)
      assert.equal(await side.evaluate(el => el.scrollTop), 190)
    }
    if (width < 500) {
      await button('副窗 · 正文')
      await page.setViewportSize({ width: 844, height: width })
      await main.waitFor()
      await page.setViewportSize({ width, height: 844 })
      await main.waitFor({ state: 'hidden' })
      await button('上下')
    }
    assert.ok(await reader.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await button('关闭阅览器')
    await page.getByRole('link', { name: '返回列表' }).click()
    await row.click()
    await page.waitForURL('**/#desk/8/' + old.id)
    await open()
    assert.equal(await reader.getByLabel('正在阅读的版本').inputValue(), old.id)
    assert.deepEqual(errors, [])
  })
})
