import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { choices, progress } from './delivery-fixture.ts'
import { launch } from './fixture.ts'

test('桌面和手机按交付链接对照进度查询，重开后直接找到原验收，不执行写操作', async t => {
  const app = await launch()
  t.after(app.close)
  const { reading, accepted } = await choices(app)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const reopened of [false, true]) {
    if (reopened) await app.request('/tasks/2/after-accept', { action: 'reopen', requestId: 'again', acceptanceId: 1 })
    const before = await app.request('/tasks')
    const task = await progress(app.request, 2, reading)
    for (const width of [1360, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 812 }, hasTouch: width === 360 })
      page.setDefaultTimeout(5000)
      const writes: string[] = []
      page.on('request', r => { if (r.method() !== 'GET') writes.push(r.url()) })
      await page.goto(`${app.url}/#desk/2/${reading}`)
      const facts = page.getByRole('navigation', { name: '交付对照' })
      const link = (label: string) => facts.getByRole('link', { name: new RegExp(label) })
      const check = async (label: string, id: string) => assert.equal(await link(label).getAttribute('href'), `#desk/2/${id}`)
      await check('所读交付', task.readingRunId)
      await check('最新交付', task.latestDeliveryRunId)
      if (reopened) {
        await page.locator('.notice').filter({ hasText: '已指定继续起点，尚未启动执行' }).waitFor()
        assert.equal(task.startingRunId, accepted)
        await check('继续起点', task.startingRunId)
        assert.equal(await link('验收选定').count(), 0)
        await check('上次验收', task.lastAcceptedRunId)
        await link('上次验收').click()
        await page.getByText('用户选定', { exact: true }).first().waitFor()
        assert.equal(await page.getByLabel('切换执行记录').inputValue(), accepted)
      } else {
        await check('验收选定', task.acceptedRunId)
        assert.equal(await link('继续起点').count(), 0)
        await check('父任务部分采用', task.adoptions[0].runId)
        await link('父任务部分采用').click()
        await page.getByText('复核旧模板', { exact: true }).first().waitFor()
        await page.goto(`${app.url}/#desk/1`)
        await check('当前部分采用 · 子任务 #2', task.adoptions[0].runId)
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      assert.deepEqual(writes, [])
      await page.close()
    }
    assert.deepEqual(await app.request('/tasks'), before)
  }
})
