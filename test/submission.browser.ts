import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { join } from 'node:path'
import { feedbackFixture } from './feedback-fixture.ts'

async function unobscured(target: Locator) {
  await target.waitFor()
  assert.ok(await target.evaluate(el => {
    const { left, right, top, bottom } = el.getBoundingClientRect()
    const x = (left + right) / 2
    return left >= 0 && right <= innerWidth && [top + 1, (top + bottom) / 2, bottom - 1]
      .every(y => el.contains(document.elementFromPoint(x, y)))
  }), `${await target.innerText()} 被遮挡或超出视口`)
}

test('从原版追问不换版，另交版本和阶段稿分开核对，服务没有切换', { timeout: 90000 }, async t => {
  const { app, original, run, task } = await feedbackFixture(t, true, '核对导出说明', '开发')
  const sourceRunId = original.id
  const newer = await run('b', { sourceRunId, question: '另交范围说明' })
  const stage = await run('stage', { sourceRunId, question: '交回缺少文档的阶段稿' })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  const views = []
  t.after(() => browser.close())
  for (const width of [1360, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, hasTouch: width === 390 })
    page.setDefaultTimeout(8000)
    const facts = page.getByRole('navigation', { name: '交付对照' })
    const evidence = async (name: string) => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (process.env.SUBMISSION_SHOTS) await page.screenshot({ path: join(process.env.SUBMISSION_SHOTS, `${width}-${name}.png`) })
    }
    const results = page.getByRole('region', { name: '成果与协作' })
    const latest = facts.getByRole('link', { name: /最新交付/ })
    const checkReading = async (name: string, number: number, id: string) => {
      await results.getByRole('button', { name: '打开阅览器' }).waitFor()
      await evidence(name)
      const reading = facts.getByRole('link', { name: /所读/ })
      await unobscured(reading)
      assert.match(await reading.innerText(), new RegExp(`第 ${number} 次`))
      assert.equal(await reading.getAttribute('href'), `#desk/1/${id}`)
      await unobscured(latest)
      assert.equal(await latest.innerText(), '最新交付（正式） · 第 2 次')
      assert.equal(await latest.getAttribute('href'), `#desk/1/${newer.id}`)
      await unobscured(facts.getByText('服务未切换'))
      for (const label of ['执行过程', '用量统计']) {
        assert.equal(await results.getByText(label, { exact: true }).count(), 1, `${name} 只显示所读版本的${label}`)
      }
    }
    await page.goto(`${app.url}/#desk/1/${sourceRunId}`)
    await unobscured(facts.getByText('正式交付', { exact: true }))
    const proof = facts.getByText('查看交付依据')
    await unobscured(proof)
    await proof.click()
    await facts.getByText(/对照 export.txt/).waitFor()
    await checkReading('reading', 1, original.id)
    const details = await facts.innerText()
    assert.match(details, /林深 提交/)
    assert.match(details, /文稿版本/)
    assert.ok(details.includes(`代码版本 ${original.revision!.slice(0, 8)}`))
    assert.match(details, /要求.*核对导出说明/)
    assert.doesNotMatch(details, /[\da-f]{8}-[\da-f]{4}-|[\da-f]{40}|要求 1:0/)
    const draft = page.getByLabel('当前推进').getByRole('link', { name: /阶段稿.*有缺口.*第 3 次/ })
    await unobscured(draft)
    assert.equal(await draft.getAttribute('href'), `#desk/1/${stage.id}`)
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
    const heading = page.getByRole('heading', { name: '我 → 林深' })
    const title = await heading.evaluate(el => el.parentElement!.innerText)
    assert.ok(title.includes(`第 1 次执行的交付 · ${original.revision!.slice(0, 8)} · 历史旧版`), title)
    assert.ok(await heading.evaluate(el => el.scrollWidth <= el.clientWidth &&
      el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight))), '追问双方在同一行完整显示')
    const back = page.getByRole('link', { name: '回到原交付' })
    await unobscured(back)
    assert.equal(await back.getAttribute('href'), `#desk/1/${original.id}`)
    await back.click()
    await unobscured(draft)
    await draft.click()
    await unobscured(facts.getByText('阶段稿 · 有缺口', { exact: true }))
    await unobscured(facts.getByText(/项目文档缺失/))
    await results.getByText('已核对导出范围，使用说明还没补齐。', { exact: true }).waitFor()
    await checkReading('gap', 3, stage.id)
    await latest.click()
    await page.locator(`[data-reading-id="${newer.id}"]`).waitFor()
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), newer.id)
    await results.getByText('范围说明第二版', { exact: true }).waitFor()
    await checkReading('latest', 2, newer.id)
    views.push({ page, results, latest, evidence })
  }

  const reply = await run('answer', { sourceRunId, question: '小人何时会动' })
  for (const { page, results, latest, evidence } of views) {
    const answer = results.getByRole('link', { name: /第 4 次执行.*对话回复/ })
    await unobscured(answer)
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), newer.id)
    assert.equal(await latest.getAttribute('href'), `#desk/1/${newer.id}`)
    await answer.click()
    await results.getByText('小人在移动时才会播放动作。', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), reply.id)
    await unobscured(latest)
    await evidence('answer')
    await latest.click()
    await results.getByText('范围说明第二版', { exact: true }).waitFor()
    await page.close()
  }
})
