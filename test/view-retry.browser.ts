import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { recordViews } from '../src/artifacts/catalog.ts'
import { contentDigest } from '../src/artifacts/store.ts'
import { catalogFixture, sample } from './artifact-catalog-fixture.ts'
import { launch } from './fixture.ts'

test('项目视图读取页外区块失败，回正文重试核对成功后才能验收', { timeout: 45000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { db, start } = await catalogFixture(app)
  t.after(() => db.close())
  const { id } = start([sample('first')])
  await recordViews(db, app.dir, id, 'project')
  const sections = Array.from({ length: 11 }, (_, i) => ({
    id: `s${i + 1}`, title: i === 8 ? '附录' : `章节 ${i + 1}`,
    blocks: [{ id: 'b', kind: 'text', text: `段落 ${i + 1}` }],
  }))
  const manifest = JSON.stringify({ formatVersion: 1, title: '分页稿件', assets: [], sections, projections: [
    { schema: 'sample', schemaVersion: 1, anchors: [{ sectionId: 's1' }, { sectionId: 's9' }], dataRef: { sectionId: 's9', blockId: 'b' } },
  ] })
  const digest = contentDigest(manifest)
  db.prepare('UPDATE artifacts SET manifest=?,digest=? WHERE runId=?').run(manifest, digest, id)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const width of [1440, 1360, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: width === 1440 ? 960 : 844 }, hasTouch: width < 500 })
    page.setDefaultTimeout(5000)
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const button = (name: string) => reader.getByRole('button', { name, exact: true })
    const accept = button('验收主读整份交付')
    const retry = button('重试读取此节')
    const appendix = `**/runs/${id}/artifact/sections/s9?taskId=1&digest=${digest}`
    const release = Promise.withResolvers<void>()
    let attempts = 0
    await page.route(appendix, async route => {
      attempts++
      if (attempts === 1) return route.fulfill({ status: 503 })
      if (attempts === 2) return route.fulfill({ json: sections[0] })
      await release.promise
      return route.continue()
    })
    await page.goto(app.url + '/#desk/1/' + id)
    await page.locator('.art-site').getByText('打开阅览器').click()
    await accept.waitFor()
    assert.equal(attempts, 0)
    await button('first').click()
    await reader.getByText(/已返回正文/).waitFor()
    await reader.getByText('段落 1', { exact: true }).waitFor()
    assert.equal(attempts, 1)
    assert.equal(await accept.count(), 0)
    const warning = reader.getByRole('alert').filter({ hasText: /附录.*读取失败.*暂不能验收/ })
    assert.ok(await warning.isVisible(), '回正文后应说明哪一节读取失败，为什么不能验收')
    assert.ok(await reader.locator('.art-page').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await page.screenshot({ path: `.scratch/screens/view-retry-${width}.png` })
    const invalid = page.waitForResponse(appendix)
    await retry.click()
    await invalid
    await retry.waitFor()
    assert.equal(attempts, 2)
    assert.equal(await accept.count(), 0, '其他区块的成功响应不能解除阻断')
    const valid = page.waitForResponse(appendix)
    try {
      if (width < 500) await retry.tap()
      else await retry.click()
      await reader.getByText(/正在重试/).waitFor()
      assert.equal(await accept.count(), 0, '请求未返回时不能验收')
    } finally { release.resolve() }
    assert.deepEqual(await (await valid).json(), sections[8])
    await accept.waitFor()
    assert.equal(await warning.count(), 0)
    assert.ok(await reader.getByText('段落 1', { exact: true }).isVisible())
    let reads = 0
    await page.route(/\/sections\/s1[01]\?/, route => ++reads <= 2 ? route.fulfill({ status: 409 }) : route.continue())
    await button('下一页').click()
    await reader.getByText('段落 9', { exact: true }).waitFor()
    assert.equal(attempts, 3)
    {
      await button('重试区块').nth(1).waitFor()
      const failures = reader.getByRole('alert').filter({ hasText: '暂不能验收' })
      const first = await failures.innerText()
      await retry.click()
      await failures.filter({ hasText: first.includes('章节 10') ? '章节 11' : '章节 10' }).waitFor()
      await reader.getByText(first.includes('章节 10') ? '段落 10' : '段落 11', { exact: true }).waitFor()
      assert.equal(await button('重试区块').count(), 1)
      assert.equal(reads, 3, '不自动重试其他失败章节')
      assert.equal(await accept.count(), 0, '还有其他区块失败时不能验收')
      await retry.click()
      await accept.waitFor()
      await reader.getByText('段落 10', { exact: true }).waitFor()
      await reader.getByText('段落 11', { exact: true }).waitFor()
      assert.equal(await button('重试区块').count(), 0)
    }
    await page.close()
  }
})
