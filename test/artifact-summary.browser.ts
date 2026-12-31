import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'
import { calls } from './fixture.ts'

test('双窗摘要各回所读版本，拒用另一版的摘要，保留原报告提要', { timeout: 85000 }, async t => {
  const app = await baseline()
  t.after(() => app.close())
  const [article, older, newer] = app.rows
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    const save = db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id=?`)
    for (const row of [older, newer]) {
      const manifest = JSON.stringify({ formatVersion: 1, title: '修订原件', assets: [],
        sections: [{ id: 'chapter', title: '修订', blocks: [{ id: 'source', kind: 'text', text: row.output }] }],
        summary: row === older ? [{ text: '第一版作者概括', target: { sectionId: 'chapter', blockId: 'source' } }] : [] })
      save.run(manifest, sha(manifest), row.id)
    }
  } finally { db.close() }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const errors: string[] = []
  mkdirSync('.scratch/summary', { recursive: true })
  for (const [width, height] of [[1440, 960], [390, 844], [320, 568], [1360, 844]]) {
    const touch = width < 500
    const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch })
    page.setDefaultTimeout(6000)
    page.on('pageerror', error => errors.push(error.name))
    page.on('response', res => { if (res.status() >= 400) errors.push(String(res.status())) })
    const click = (button: Locator) => touch ? button.tap() : button.click()
    const open = page.locator('.art-site').getByRole('button', { name: '打开阅览器' })
    const main = page.getByRole('region', { name: '正在阅读' })
    const side = page.getByRole('region', { name: '对照' })
    const summary = (pane: Locator) => pane.getByRole('button', { name: '摘要', exact: true })
    const fits = async () => assert.ok(await page.evaluate(() => Array.from(document.querySelectorAll('html,.art-reader,.art-page,.reader-excerpt')).every(el => el.scrollWidth <= el.clientWidth + 1)))
    const shot = (stage: string) => page.screenshot({ path: `.scratch/summary/${width}-${stage}.png` })
    await page.goto(`${app.url}/#desk/5/${article.id}`)
    await click(open)
    if (touch) await click(summary(main))
    else {
      await main.getByRole('button', { name: '正文', exact: true }).focus()
      await page.keyboard.press('Tab')
      assert.ok(await summary(main).evaluate(el => el === document.activeElement))
      await page.keyboard.press('Enter')
    }
    const line = app.real ? 28 : article.output.split('\n').indexOf('## 验证结果') + 1
    const label = article.output.split('\n')[line - 1].replace(/^#+\s*/, '')
    const entry = main.locator('.reader-excerpt').filter({ hasText: label }).first()
    await entry.waitFor()
    await fits()
    await shot('article')
    await click(entry)
    const sourceLine = app.real ? line : article.output.split('\n').indexOf('|导入|人工|已复核|示例|') + 1
    const target = main.locator(`[data-located][data-source-line="${sourceLine}"]`)
    if (!app.real) assert.match(await target.innerText(), /导入\s*人工\s*已复核\s*示例/)
    await target.waitFor()
    assert.ok(await target.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(rect.x + 10, rect.y + 10))
    }))
    await shot('located')
    await click(summary(main))
    if (touch) {
      await page.setViewportSize({ width: height, height: width })
      await fits()
      await page.setViewportSize({ width, height })
    }
    await main.locator('.art-summary[data-target="summary"] button').first().click()
    await main.locator('.art-body [data-located]').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.art-reader').waitFor({ state: 'detached' })
    assert.ok(await open.evaluate(el => document.activeElement === el))
    const oldHints = await app.request(`/runs/${older.id}/artifact/hints`)
    assert.equal(oldHints.summary[0].text, '第一版作者概括')
    let injected = false
    await page.route(`**/runs/${newer.id}/artifact/hints?*`, async route => {
      injected = true
      const response = await route.fetch()
      await route.fulfill({ response, json: { ...await response.json(), summary: oldHints.summary } })
    })
    await page.goto(`${app.url}/#desk/8/${newer.id}`)
    await click(open)
    await page.getByLabel('对照版本').selectOption(older.id)
    await click(summary(main))
    await main.locator('.reader-excerpt').getByText('本地节选').waitFor()
    assert.ok(injected)
    assert.equal(await main.getByText('第一版作者概括').count(), 0)
    assert.ok(await side.locator('.art-body').isVisible())
    await click(summary(side))
    const author = side.getByText('第一版作者概括')
    await author.waitFor()
    await fits()
    await shot('compare')
    await click(author)
    await side.locator(`[data-section="chapter"] [data-located]`).waitFor()
    assert.ok(await main.locator('.reader-brief').isVisible())
    await click(main.locator('.reader-excerpt').first())
    await main.locator(`[data-section="chapter"] [data-located]`).waitFor()
    for (const [pane, row] of [[main, newer], [side, older]] as const) {
      assert.equal(sha((await pane.locator('.art-text').textContent())!), sha(row.output))
    }
    await page.close()
    console.log(width, 'OK')
  }
  assert.deepEqual(errors, [])
  assert.equal(existsSync(join(app.dir, 'requests.jsonl')) ? calls(app.dir).length : 0, 0)
})
