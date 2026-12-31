import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { launch, prepare } from './fixture.ts'
import { seedReview } from './artifact-fixture.ts'

test('工作台跨宽度切换时保留草稿，手机可对照成果并从队列切换任务', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  for (const goal of ['核对启动链路', '整理验证记录']) await app.request('/tasks', { projectId, goal })

  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1360, height: 844 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10000)
  const resize = (width: number) => page.setViewportSize({ width, height: 844 })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const workspace = page.locator('.workspace')
  const queue = workspace.locator('.work-queue')
  const main = workspace.locator('.work-main')
  const results = workspace.locator('.work-results')
  const other = queue.locator('a[href$="#desk/2"]')
  const composer = workspace.locator('.composer textarea')
  const fit = async () => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert.ok(overflow <= 0, `${page.viewportSize()?.width}px 下页面横向溢出 ${overflow}px`)
  }
  const box = async (panel: Locator) => {
    await panel.waitFor()
    const rect = await panel.boundingBox()
    assert.ok(rect && rect.y < 844 && rect.y + rect.height > 0, `${panel} 应在视口内可见`)
    return rect
  }
  const desktop = async () => {
    await button('收起队列').waitFor()
    const [left, center, right] = await Promise.all([queue, main, results].map(box))
    assert.ok(left.x + left.width <= center.x && center.x + center.width <= right.x, '桌面应并排显示三列')
    await fit()
  }
  const mode = async (layout: 'focus' | 'compare') => {
    await page.locator(`.workspace[data-layout="${layout}"]`).waitFor()
    assert.equal(await button('聚焦').getAttribute('aria-pressed'), String(layout === 'focus'))
    assert.equal(await button('对照').getAttribute('aria-pressed'), String(layout === 'compare'))
    assert.equal(new URL(page.url()).hash, '#desk/1')
    await fit()
  }

  await page.goto(`${app.url}/#desk/1`)
  await desktop()
  await button('收起队列').click()
  await other.waitFor({ state: 'hidden' })
  await button('展开队列').click()
  await other.waitFor()
  await desktop()

  await resize(390)
  await mode('focus')
  const draft = '先核对日志，不发送'
  await composer.fill(draft)
  await button('对照').click()
  await mode('compare')
  assert.equal(await composer.inputValue(), draft)
  await main.locator('.blackboard').waitFor()
  const [top, bottom] = await Promise.all([main, results].map(box))
  assert.ok(top.y + top.height <= bottom.y, '手机对照时正文在上，成果在下')
  await page.setViewportSize({ width: 844, height: 390 })
  await mode('compare')
  const [left, right] = await Promise.all([main, results].map(box))
  assert.ok(left.x + left.width <= right.x, '宽屏对照时要求和成果应左右并排')
  await resize(360)
  await fit()
  await button('聚焦').click()
  await mode('focus')
  assert.equal(await composer.inputValue(), draft)

  await button('工作队列').click()
  await queue.waitFor()
  await fit()
  await other.click()
  await queue.waitFor({ state: 'hidden' })
  await page.waitForURL('**/#desk/2')
  await main.getByRole('heading', { name: '整理验证记录', exact: true }).waitFor()
  await resize(1360)
  await desktop()
})

test('手机对照时两窗独立滚动，切回聚焦仍是所选的旧交付', async t => {
  const app = await launch()
  t.after(app.close)
  await seedReview(app)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  page.setDefaultTimeout(8000)
  await page.goto(app.url + '/#desk/1/report')
  const record = page.getByLabel('切换执行记录')
  await page.getByRole('button', { name: '对照', exact: true }).tap()
  await page.locator('.work-results .art-entry').waitFor()
  const main = page.locator('.work-main')
  const results = page.locator('.work-results')
  await results.evaluate(node => node.scrollTo(0, 100))
  assert.ok(await results.evaluate(node => node.scrollTop > 0))
  assert.equal(await main.evaluate(node => node.scrollTop), 0)
  await page.getByRole('button', { name: '聚焦', exact: true }).tap()
  assert.equal(await record.inputValue(), 'report')
  assert.equal(new URL(page.url()).hash, '#desk/1/report')
})
