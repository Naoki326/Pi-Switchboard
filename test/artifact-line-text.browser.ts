import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { sha } from './artifact-baseline.ts'
import { seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'

const text = '折行😀'.repeat(80) + '\r\n' + '前段\r\n'.repeat(100) + '\r\n摘要落点\r下一行\n' +
  '中段\n'.repeat(300) + '  搜索落点\t保留空格  \r\n' + '尾段\n'.repeat(100)
const manifest = JSON.stringify({ formatVersion: 1, title: '纯文本长块', assets: [],
  sections: [{ id: 'chapter', title: '章节', blocks: [{ id: 'body', kind: 'text', text }] }],
  summary: [{ text: '回查中间两行', target: { sectionId: 'chapter', blockId: 'body',
    range: { kind: 'text', startLine: 103, endLine: 104 } } }],
})

async function hit(paragraph: Locator, needle: string) {
  return paragraph.evaluate((el, needle) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode as Text
      const start = node.data.indexOf(needle)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + needle.length)
      const rect = range.getBoundingClientRect()
      return el.contains(document.elementFromPoint(rect.x + 3, rect.y + rect.height / 2))
    }
    return false
  }, needle)
}

test('纯文本长块按搜索与摘要行号回跳，保留原文和跨行复制', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='report'`)
      .run(manifest, sha(manifest))
  } finally { db.close() }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const [width, height] of [[1440, 960], [390, 844], [320, 568], [1360, 844]]) await t.test(String(width), async t => {
    const touch = width < 500
    const page = await browser.newPage({ viewport: { width, height }, isMobile: touch, hasTouch: touch,
      permissions: ['clipboard-read', 'clipboard-write'] })
    t.after(() => page.close())
    page.setDefaultTimeout(4000)
    const click = (button: Locator) => touch ? button.tap() : button.click()
    await page.goto(app.url + '/#desk/1/report')
    await click(page.getByRole('button', { name: '阅读全文' }))
    const pane = page.getByRole('region', { name: '正在阅读' })
    const paragraph = pane.locator('.art-text')
    assert.equal(await paragraph.textContent(), text)
    const copy = () => paragraph.evaluate(async el => {
      getSelection()!.selectAllChildren(el)
      if (!document.execCommand('copy')) throw Error('复制失败')
      getSelection()!.removeAllRanges()
      return navigator.clipboard.readText()
    })
    const original = await copy()
    assert.ok(original.includes('摘要落点') && original.includes('搜索落点'))
    const search = pane.getByLabel('搜索正文')
    await search.fill('搜索落点')
    await click(pane.getByRole('button', { name: '查找下一节' }))
    const located = pane.locator('.art-body [data-located]')
    await located.waitFor()
    const searchHit = await hit(paragraph, '搜索落点')
    const searchLine = await located.textContent()
    await click(pane.getByRole('button', { name: '摘要', exact: true }))
    await click(pane.getByText('回查中间两行'))
    await paragraph.waitFor()
    const summaryHit = await hit(paragraph, '摘要落点')
    assert.deepEqual({ searchHit, summaryHit }, { searchHit: true, summaryHit: true })
    assert.equal(searchLine, '  搜索落点\t保留空格  ')
    assert.equal(await located.textContent(), '摘要落点')
    assert.equal(await paragraph.textContent(), text)
    assert.equal(await copy(), original)
    await page.screenshot({ path: `.scratch/line-text/${width}.png` })
    assert.ok(await paragraph.locator('*').count() < 10)
    assert.ok(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const select = pane.getByRole('button', { name: '选中此段' })
    assert.equal(await select.getAttribute('aria-pressed'), 'true')
    await click(select)
    await pane.locator('[data-block="body"][data-located]').waitFor()
    assert.equal(await paragraph.textContent(), text)
  })
})
