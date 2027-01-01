import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { join } from 'node:path'
import { feedbackFixture } from './feedback-fixture.ts'

test('从原版追问不换版，另交版本和阶段稿分开核对，服务没有切换', { timeout: 90000 }, async t => {
  const { app, original, run, task } = await feedbackFixture(t, true, '核对导出说明', '开发')
  const sourceRunId = original.id
  const newer = await run('b', { sourceRunId, question: '另交范围说明' })
  const stage = await run('stage', { sourceRunId, question: '交回缺少文档的阶段稿' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  for (const width of [1360, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, hasTouch: width === 390 })
    page.setDefaultTimeout(8000)
    const facts = page.getByRole('navigation', { name: '交付对照' })
    const evidence = async (name: string) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (process.env.SUBMISSION_SHOTS) await page.screenshot({ path: join(process.env.SUBMISSION_SHOTS, `${width}-${name}.png`) })
    }
    await page.goto(`${app.url}/#desk/1/${sourceRunId}`)
    await facts.getByText('正式交付', { exact: true }).waitFor()
    assert.equal(await facts.getByRole('link', { name: /最新交付/ }).getAttribute('href'), `#desk/1/${newer.id}`)
    assert.equal(await facts.getByRole('link', { name: /所读交付/ }).getAttribute('href'), `#desk/1/${original.id}`)
    await facts.getByText('服务未切换').waitFor()
    await facts.getByText('查看交付依据').click()
    await facts.getByText(/对照 export.txt/).waitFor()
    await facts.evaluate(el => el.scrollIntoView({ block: 'start' }))
    await evidence('reading')
    await page.getByRole('button', { name: '打开阅览器' }).click()
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    await reader.getByRole('button', { name: /追问这份/ }).click()
    const question = `小人何时会动？（${width}）`
    await page.getByLabel('追问内容').fill(question)
    await page.getByRole('button', { name: '发送追问' }).click()
    await page.locator('.mail-question').filter({ hasText: question }).waitFor()
    await page.locator('.mail-answer').first().waitFor()
    await evidence('reply')
    assert.equal((await app.request('/mail')).find((m: { question: string }) => m.question === question).runId, sourceRunId)
    assert.equal((await task()).runs.length, 3)
    await page.goto(`${app.url}/#desk/1/${stage.id}`)
    await facts.getByText('阶段稿 · 有缺口', { exact: true }).waitFor()
    await facts.getByText(/项目文档缺失/).waitFor()
    await facts.evaluate(el => el.scrollIntoView({ block: 'start' }))
    await evidence('gap')
    await facts.getByRole('link', { name: /最新交付/ }).click()
    await page.locator(`[data-reading-id="${newer.id}"]`).waitFor()
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), newer.id)
    await page.close()
  }
})
