import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { baseline } from './artifact-baseline.ts'

test('键盘开启对读、换向、关闭，焦点和画布订阅返回原处', { timeout: 170000 }, async t => {
  const app = await baseline()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  mkdirSync('.scratch/focus', { recursive: true })
  for (const width of [390, 1440, 320, 1360]) await t.test(String(width), async t => {
    const viewport = { width, height: width === 320 ? 568 : width === 390 ? 844 : 960 }
    const page = await browser.newPage({ viewport, hasTouch: width < 500 })
    t.after(() => page.close())
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.name))
    await page.addInitScript(() => {
      const observing = new Set<ResizeObserver>()
      window.ResizeObserver = class extends ResizeObserver {
        observe(element: Element, options?: ResizeObserverOptions) {
          if (element.matches('.mm-canvas')) observing.add(this)
          super.observe(element, options)
        }
        disconnect() { observing.delete(this); super.disconnect() }
      }
      const handlers = new Set<EventListenerOrEventListenerObject>()
      for (const op of ['addEventListener', 'removeEventListener'] as const) {
        const original = EventTarget.prototype[op]
        Object.defineProperty(EventTarget.prototype, op, { configurable: true, value: function (this: EventTarget, ...args: Parameters<typeof original>) {
          if (this instanceof Element && this.matches('.mm-canvas') && args[0] === 'wheel' && args[1]) {
            if (op === 'addEventListener') handlers.add(args[1])
            else handlers.delete(args[1])
          }
          Reflect.apply(original, this, args)
        } })
      }
      Reflect.set(window, 'mapSubscriptions', () => [observing.size, handlers.size])
    })
    const subscriptions = () => page.evaluate(() => Reflect.get(window, 'mapSubscriptions')())
    await page.goto(app.url + '/#desk/1/report')
    const open = page.locator('.art-site').getByText('打开阅览器', { exact: true })
    const dialog = page.getByRole('dialog', { name: '成果阅览器' })
    const side = dialog.getByRole('button', { name: '副窗', exact: true })
    const close = dialog.getByRole('button', { name: '关闭副窗' })
    const focused = () => page.evaluate(() => {
      const node = document.activeElement
      return node?.getAttribute('aria-label') ?? node?.textContent?.trim().slice(0, 20)
    })
    await open.waitFor()
    const initial = await subscriptions()
    for (let i = 0; i < 20; i++) {
      await open.press('Enter')
      await dialog.waitFor()
      if (!i) {
        await page.keyboard.press('Tab')
        assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)), 'Tab 应在阅览器内')
      }
      await side.press('Enter')
      await dialog.locator('.mm-canvas').waitFor()
      assert.equal(await focused(), '关闭副窗')
      assert.deepEqual(await subscriptions(), initial.map((n: number) => n + 1))
      if (!i) {
        if (width < 500) await page.setViewportSize({ width: viewport.height, height: width })
        await page.screenshot({ path: `.scratch/focus/${width}-compare.png` })
        if (width < 500) await page.setViewportSize(viewport)
      }
      if (i % 2 === 0) {
        await close.press('Enter')
        await side.waitFor()
        assert.equal(await focused(), '副窗')
        assert.deepEqual(await subscriptions(), initial)
      }
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await focused(), '打开阅览器')
      assert.deepEqual(await subscriptions(), initial)
    }
    assert.deepEqual(errors, [])
    t.diagnostic(JSON.stringify({ initial, after: await subscriptions(), closes: 20 }))
  })
})
