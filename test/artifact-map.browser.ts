import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'
import { fenced } from './artifact-fixture.ts'

test('按窗定位正文、原生引用和导图工具', { timeout: 100000 }, async t => {
  const app = await baseline()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  const tree = { name: '资料', children: [
    { name: '入口', id: 'a', source: '记录', change: '更新', ref: ['b', '失效'] },
    { name: '分支', children: [{ name: '目标', id: 'b', ref: ['a'] }] },
  ] }
  db.prepare("UPDATE runs SET output=? WHERE id='report'").run(JSON.stringify(tree))
  db.prepare("UPDATE runs SET output=? WHERE id='team'").run('## 图例\n\n' + fenced(tree, 'mindmap'))
  db.close()
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const sample = app.rows[0], lines = sample.output.split('\n')
  const line = app.real ? 84 : lines.indexOf('## 验证结果') + 1
  const title = lines[line - 1].replace(/^## /, '')
  for (const [width, height] of [[1440, 960], [390, 844], [320, 568], [1360, 900], [844, 390]]) {
    await t.test(`${width}`, async s => {
      const touch = width < 900
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch,
        permissions: ['clipboard-read', 'clipboard-write'] })
      s.after(() => page.close())
      page.setDefaultTimeout(3500)
      const errors: string[] = []
      page.on('pageerror', e => errors.push(e.name))
      await page.route('**/*', route => {
        if (route.request().method() === 'GET' && route.request().url().startsWith(app.url + '/')) return route.continue()
        errors.push('unexpected request')
        return route.abort()
      })
      const hit = (el: Locator) => touch ? el.tap() : el.click()
      const reader = page.locator('.art-reader'), main = reader.getByLabel('正在阅读', { exact: true })
      const button = (el: Locator, name: string) => el.getByRole('button', { name, exact: true })
      const open = button(page.locator('.art-site'), '打开阅览器')
      const map = main.locator('.art-views + .mm-inline')
      const snap = (name: string) => page.screenshot({ path: `.scratch/map/${width}-${name}.png` })
      const jump = async () => {
        if (await main.locator('.art-index').isVisible()) await hit(button(main.locator('.art-index'), title))
        else await main.getByLabel('跳转到章节').selectOption({ label: title })
      }
      await page.goto(`${app.url}/#desk/5/${sample.id}`)
      await hit(open)
      await hit(button(main, '导图'))
      const label = map.locator('.mm-label').filter({ hasText: title }).first()
      await label.waitFor()
      await snap('map')
      await hit(label)
      await hit(button(map, '前往正文'))
      const located = main.locator(`[data-located][data-source-line="${line}"]`)
      await located.waitFor()
      assert.equal(await located.textContent(), title)
      await snap('body')
      await hit(button(main, '导图'))
      await hit(button(map, '只看主干'))
      await hit(button(map, '放大'))
      await jump()
      await map.locator('.mm-label[aria-pressed=true]').filter({ hasText: title }).waitFor()
      await snap('selected')
      if (width === 390) {
        await hit(button(map, '放大'))
        const scale = map.locator('[title="恢复 100%"]')
        const before = await scale.textContent()
        assert.notEqual(before, '100%')
        for (const [w, h] of [[844, 390], [390, 844]]) {
          await page.setViewportSize({ width: w, height: h })
          await page.evaluate(() => new Promise<void>(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
          assert.equal(await scale.textContent(), before)
          await map.locator('.mm-label[aria-pressed=true]').filter({ hasText: title }).waitFor()
        }
      }
      assert.ok(await main.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth))
      await hit(button(main, '全屏导图'))
      const full = page.locator('dialog.mindmap')
      await hit(button(full, '全景'))
      await hit(button(full, '关闭思维导图'))
      await hit(button(main.locator('.art-links'), '查看原文'))
      assert.equal(sha(await main.locator('.art-raw pre').textContent() ?? ''), sha(sample.output))
      await page.keyboard.press('Escape')
      await reader.waitFor({ state: 'detached' })
      assert.ok(await open.evaluate(el => document.activeElement === el))
      await page.goto(app.url + '/#desk/1/report')
      await hit(open)
      await hit(button(main, '导图'))
      const source = map.locator('[data-topic="0.1"]')
      await source.waitFor()
      await source.scrollIntoViewIfNeeded()
      const rect = (await source.boundingBox())!
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2
      if (touch) {
        const cdp = await page.context().newCDPSession(page)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 28 }] })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      } else {
        await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x, y + 28); await page.mouse.up()
      }
      assert.ok((await source.boundingBox())!.y > rect.y + 15)
      await hit(button(map, '恢复布局'))
      await hit(source)
      await map.getByText('无法定位引用：失效').waitFor()
      await hit(button(map, '复制节点 ID'))
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'report#a')
      await hit(button(map, '目标'))
      await hit(button(map, '返回引用处'))
      await map.getByText('依据：记录').waitFor()
      await reader.getByLabel('对照版本').selectOption('team')
      const side = reader.getByLabel('对照', { exact: true })
      await side.locator('.mm-embedded').waitFor()
      await hit(button(side, '导图'))
      await side.locator('.art-views + .mm-inline').waitFor()
      await hit(button(side, '正文'))
      await map.waitFor()
      await side.locator('.mm-embedded').waitFor()
      await snap('compare')
      await page.keyboard.press('Tab')
      assert.deepEqual(errors, [])
    })
  }
})
