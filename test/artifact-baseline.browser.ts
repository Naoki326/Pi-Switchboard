import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { chromium, errors, type Locator } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'
import { codeId, patch } from './artifact-fixture.ts'

test('AR-01 主干成果阅读', { timeout: 120_000 }, async t => {
  const app = await baseline()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const [long, old, latest, short] = app.rows
  const dataset = app.real ? 'real' : 'substitute'
  t.diagnostic(app.real ? '已载入核对过的原件' : '仅脱敏替身，真实材料未测')

  for (const [width, height] of [[1440, 960], [1360, 900], [390, 844], [320, 568], [844, 390]]) {
    await t.test(`${dataset} ${width}×${height}`, async s => {
      const touch = width < 900
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch, reducedMotion: 'reduce' })
      s.after(() => page.close())
      page.setDefaultTimeout(5000)
      const dir = `.scratch/artifact-reader/AR-01/${dataset}/${width}`
      mkdirSync(dir, { recursive: true })
      const network: string[] = [], failures: string[] = []
      const steps: object[] = []
      s.after(() => writeFileSync(`${dir}/trace.json`, JSON.stringify({ browser: browser.version(), width, height, network, steps, failures }, null, 2)))
      page.on('pageerror', e => failures.push(e.name))
      page.on('response', r => {
        const entry = `${r.status()} ${new URL(r.url()).pathname}`
        network.push(entry)
        if (r.status() >= 400) failures.push(entry)
      })
      await page.route('**/*', route => {
        const req = route.request()
        if (req.method() === 'GET' && req.url().startsWith(app.url + '/')) return route.continue()
        failures.push(req.method() + ' unexpected request')
        return route.abort()
      })
      const hit = async (target: Locator) => {
        const [pointer] = await Promise.all([
          page.waitForEvent('console', msg => msg.text().startsWith('AR-01 pointer ')),
          touch ? target.tap() : target.click(),
        ])
        const event = pointer.text()
        assert.ok(event.startsWith(`AR-01 pointer ${touch ? 'touch' : 'mouse'} `))
        steps.push({ event })
      }
      await page.addInitScript(() => document.addEventListener('pointerdown', e => {
        if (e.isTrusted) console.debug('AR-01 pointer', e.pointerType, e.clientX, e.clientY, (e.target as Element).tagName)
      }, true))
      const snap = async (name: string) => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        steps.push({ name, route: new URL(page.url()).hash })
        await page.screenshot({ path: `${dir}/${name}.png` })
      }
      const reader = page.getByRole('dialog', { name: '成果阅览器' })
      const primary = reader.getByRole('region', { name: '正在阅读' })
      const open = page.locator('.art-site').getByRole('button', { name: '打开阅览器' })
      const history = page.getByLabel('切换执行记录', { exact: true })
      const version = reader.getByLabel('正在阅读的版本')
      const close = async () => {
        await page.keyboard.press('Escape')
        await reader.waitFor({ state: 'detached' })
        assert.ok(await open.evaluate(el => document.activeElement === el))
      }
      const original = async (row: typeof long, name: string) => {
        await hit(primary.locator('.art-links').getByRole('button', { name: '查看原文' }))
        const raw = primary.locator('.art-raw pre')
        await raw.waitFor()
        assert.equal(sha(await raw.textContent() ?? ''), sha(row.output))
        steps.push({ id: row.id, digest: sha(row.output) })
        await snap(name)
      }

      await page.goto(`${app.url}/#desk/5/${long.id}`)
      await hit(open)
      const lines = long.output.split('\n')
      const line = app.real ? 84 : lines.indexOf('## 验证结果') + 1
      const label = lines[line - 1].replace(/^## /, '')
      const jump = primary.getByLabel('跳转到章节')
      await primary.waitFor()
      await snap('5-entry')
      if (await jump.isVisible()) await jump.selectOption({ label })
      else await hit(primary.getByRole('navigation').getByRole('button', { name: label, exact: true }))
      const heading = primary.locator(`[data-located][data-source-line="${line}"]`)
      await heading.waitFor()
      assert.equal(await heading.innerText(), label)
      assert.ok(await heading.evaluate(el => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }))
      steps.push({ line, box: await heading.boundingBox() })
      await snap('5-section')
      await original(long, '5-source')
      await close()
      await page.goto(`${app.url}/#desk/6/${short.id}`)
      await hit(open)
      await original(short, '6-source')
      await close()

      await page.goto(`${app.url}/#desk`)
      const search = page.getByLabel('搜索工作', { exact: true })
      await hit(search)
      if (width === 390) {
        await page.setViewportSize({ width, height: 500 })
        await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT')
        await snap('keyboard-resize')
        await page.setViewportSize({ width, height })
      }
      await page.keyboard.type('8')
      await page.keyboard.press('Tab')
      assert.ok(await search.evaluate(el => document.activeElement !== el))
      const row = page.getByRole('link').filter({ hasText: '样本 8' })
      await hit(row)
      assert.equal(await history.inputValue(), latest.id)
      await hit(open)
      assert.equal(await version.inputValue(), latest.id)
      await original(latest, '8-latest')
      await version.selectOption(old.id)
      await original(old, '8-old')
      await close()
      assert.equal(await history.inputValue(), latest.id)
      await history.selectOption(old.id)
      const oldRoute = `#desk/8/${old.id}`
      await page.waitForURL(url => url.hash === oldRoute)
      await hit(page.getByRole('link', { name: '返回列表', exact: true }))
      await s.waitFor(async () => assert.ok(await row.evaluate(el => document.activeElement === el)))
      assert.equal(await search.inputValue(), '8')
      await snap('list')
      await hit(row)
      await page.waitForURL(url => url.hash === oldRoute)
      assert.equal(await history.inputValue(), old.id)
      await hit(open)
      assert.equal(await version.inputValue(), old.id)
      await original(old, '8-restored')
      await close()

      await page.goto(`${app.url}/#desk/1/${codeId}`)
      await hit(open)
      await hit(primary.getByText('src/例.ts', { exact: true }))
      for (const line of ['-old', '+new']) await primary.getByText(line, { exact: true }).waitFor()
      await snap('1-patch')
      const download = page.waitForEvent('download')
      await hit(primary.getByRole('link', { name: '下载完整补丁' }))
      assert.equal(readFileSync(await (await download).path(), 'utf8'), patch)
      await close()
      for (const id of [long.id, short.id, old.id, latest.id, codeId]) assert.ok(network.includes(`200 /api/runs/${id}/report`))
      assert.deepEqual(failures, [])
    })
  }

  await t.test('已显示的入口在页面无响应时也必须判为超时', async s => {
    const page = await browser.newPage()
    s.after(() => page.close())
    await page.goto(`${app.url}/#desk/5/${long.id}`)
    const open = page.locator('.art-site').getByRole('button', { name: '打开阅览器' })
    page.setDefaultTimeout(5000)
    await open.waitFor()
    const session = await page.context().newCDPSession(page)
    await session.send('Debugger.enable')
    const paused = new Promise<void>(resolve => session.once('Debugger.paused', () => resolve()))
    const evaluation = session.send('Runtime.evaluate', { expression: 'debugger' })
    await paused
    try {
      await assert.rejects(open.click({ timeout: 500 }), errors.TimeoutError)
    } finally {
      await session.send('Debugger.resume')
      await evaluation
    }
    await open.click({ timeout: 5000 })
    await page.getByRole('region', { name: '正在阅读' }).waitFor()
  })
})
