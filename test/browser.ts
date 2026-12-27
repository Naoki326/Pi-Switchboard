import test from 'node:test'
import { chromium } from 'playwright-core'
import { launch } from './fixture.ts'

test('工作台', async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const goal = '比较两种导出方案'
  await page.goto(app.url)
  await click('新建任务')
  await page.getByLabel('工作目标').fill(goal)
  await click('创建任务')
  await page.getByRole('heading', { name: goal }).waitFor()
  await page.reload()
  await click('归档任务')
  await page.getByText('已归档', { exact: true }).waitFor()
  await page.reload()
  await page.getByRole('heading', { name: goal }).waitFor()
  await click('移出归档')
  await click('委派调查')
  await page.getByText('执行进展').waitFor()
  await page.reload()
  await page.getByRole('heading', { name: '调查结果' }).waitFor()
  await page.getByText('查看证据', { exact: false }).click()
  await page.getByText(/"导出,示例"/).waitFor()
  await page.getByText('私有会话 · 仅 Switchboard 可用').waitFor()
})
