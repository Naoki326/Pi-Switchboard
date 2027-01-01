import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { launch, prepare, waitRun } from './fixture.ts'

function scrollPosition(link: Locator) {
  return link.evaluate(node => {
    let y = 0
    for (let parent = node.parentElement; parent; parent = parent.parentElement) y += parent.scrollTop
    return y
  })
}

for (const [width, height] of [[1440, 900], [390, 844], [320, 568]]) {
  test(`跨项目工作列表 · ${width}px`, async t => {
    const app = await launch()
    t.after(app.close)
    const { request } = app
    const { projectId, agentId } = await prepare(app)
    const inventory = await request('/projects', { path: app.second })
    const deliver = async (taskId: number, sourceRunId?: string) => {
      const run = await request(`/tasks/${taskId}/runs`, {
        agentId, requestId: crypto.randomUUID(),
        ...(sourceRunId && { sourceRunId, question: '补充核对 src/start.ts' }),
      })
      await waitRun(app, run.id, r => r.status === 'succeeded')
      return run.id as string
    }
    const independent = '整理访谈纪要'
    const { id } = await request('/tasks', { goal: independent })
    await request(`/tasks/${id}/accept`, { runId: await deliver(id) })

    const browser = await chromium.launch({ executablePath: process.env.CHROME })
    t.after(() => browser.close())
    const open = async (route: string) => {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: width < 500,
        hasTouch: width < 500, reducedMotion: 'reduce' })
      page.setDefaultTimeout(6000)
      await page.goto(`${app.url}/#${route}`)
      const work = (goal: string) => page.getByRole('link').filter({ hasText: goal })
      const search = page.getByLabel('搜索工作', { exact: true })
      const fit = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${width}px 下页面横向溢出`)
      return { page, work, search, fit }
    }

    await t.test('零待办时从首页免选项目查找独立工作', async home => {
      const { page, work, search, fit } = await open('home')
      home.after(() => page.close())
      await page.getByText(/目前没有待处理的工作|待办已清空|暂无待办/).first().waitFor()
      const query = page.getByLabel('免选项目检索全部工作', { exact: true })
      await query.fill('访谈', { timeout: 2000 })
      await fit()
      await page.getByRole('button', { name: '查找全部', exact: true }).click()
      await page.waitForURL(url => url.hash === '#desk')
      await work(independent).waitFor()
      assert.equal(await search.inputValue(), '访谈')
      await fit()
    })

    await t.test('默认跨项目搜索，收到新版后返回列表并重读第一版', async desk => {
      const orders = '核对订单导出'
      const goal = '核对库存快照 README.md'
      const other = await request('/tasks', { goal: orders, projectId })
      const target = await request('/tasks', { goal, projectId: inventory.id, priority: '低' })
      const { page, work, search, fit } = await open('desk')
      desk.after(() => page.close())
      await search.waitFor({ timeout: 2000 })
      const phase = page.getByLabel('按状态筛选', { exact: true })
      const row = work(goal)
      await work(independent).waitFor()
      await work(orders).waitFor()
      await row.waitFor()
      await search.fill('库存快照')
      await work(orders).waitFor({ state: 'hidden' })
      await work(independent).waitFor({ state: 'hidden' })
      await row.waitFor()
      await fit()

      const first = await deliver(target.id)
      const second = await deliver(target.id, first)
      for (let i = 1; i <= 16; i++) {
        const sample = await request('/tasks', { goal: `核对访谈样本 ${i}`, priority: '高' })
        await deliver(sample.id)
      }
      await page.reload()
      await search.fill('核对')
      await work(orders).waitFor()
      await phase.selectOption({ label: '已交回' })
      await work(orders).waitFor({ state: 'hidden' })
      await work('核对访谈样本 16').waitFor()
      await row.focus()
      await row.evaluate(link => link.scrollIntoView({ block: 'center', behavior: 'instant' }))
      const y = await scrollPosition(row)
      assert.ok(y > 0, '打开工作前须实际滚动命中列表')
      await fit()
      await row.click()
      const history = page.getByLabel('切换执行记录', { exact: true })
      const original = `#desk/${target.id}/${first}`
      assert.equal(await history.inputValue(), second)
      await history.selectOption(first)
      await page.waitForURL(url => url.hash === original)
      const third = await deliver(target.id, second)
      const latest = page.getByRole('navigation', { name: '交付对照' }).getByRole('link', { name: /最新交付/ })
      await desk.waitFor(async () => assert.equal(await latest.getAttribute('href'), `#desk/${target.id}/${third}`),
        { timeout: 8000 })
      assert.equal(await history.inputValue(), first)
      assert.equal(new URL(page.url()).hash, original)
      await fit()

      if (width < 500) await page.getByRole('button', { name: '工作队列', exact: true }).click()
      await page.getByRole('link', { name: '工作队列 · 切换到 #' + other.id, exact: true }).click()
      await page.getByRole('heading', { name: orders, exact: true }).waitFor()
      await page.getByRole('link', { name: '返回列表', exact: true }).click()
      await page.waitForURL(url => url.hash === '#desk')
      await row.waitFor()
      assert.equal(await search.inputValue(), '核对')
      assert.equal(await phase.inputValue(), '已交回')
      await work(orders).waitFor({ state: 'hidden' })
      await desk.waitFor(async () => {
        assert.ok(await row.evaluate(link => document.activeElement === link), '焦点应回到原工作')
        const restored = await scrollPosition(row)
        assert.ok(Math.abs(restored - y) < 3, `列表滚动位置应从 ${restored} 恢复到 ${y}`)
      })
      await row.click()
      await page.waitForURL(url => url.hash === original)
      assert.equal(await history.inputValue(), first)
    })
  })
}
