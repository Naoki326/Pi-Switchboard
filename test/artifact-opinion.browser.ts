import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium, type Locator } from 'playwright-core'
import { baseline } from './artifact-baseline.ts'
import { calls, waitRun } from './fixture.ts'

for (const width of [1440, 390, 320, 1360]) test(`旧双稿末段意见、补齐和回应回看 · ${width}`,
  { skip: !process.env.ARTIFACT_SAMPLES, timeout: 45000 }, async t => {
    const app = await baseline()
    t.after(app.close)
    assert.ok(app.real)
    const [first, other] = app.rows.filter(r => r.taskId === 8)
    const excerpt = JSON.parse(first.output).play[12]
    assert.ok(typeof excerpt === 'string' && !other.output.includes(excerpt))
    const agent = await app.request('/agents', { name: '主编', role: '核对范围', provider: 'lab', model: 'scout' })
    await app.request('/tasks/8/team', { revision: 0, ownerAgentId: agent.id, participantIds: [] })
    const browser = await chromium.launch({ executablePath: process.env.CHROME })
    t.after(() => browser.close())
    const page = await browser.newPage({
      viewport: { width, height: width === 1440 ? 960 : width === 320 ? 568 : 844 }, hasTouch: width < 500,
    })
    page.setDefaultTimeout(7000)
    const press = (button: Locator) => width < 500 ? button.tap() : button.click()
    await page.goto(app.url + '/#desk/8/' + first.id)
    await press(page.getByRole('button', { name: '打开阅览器', exact: true }))
    const reader = page.getByRole('dialog', { name: '成果阅览器' })
    const form = page.getByRole('dialog', { name: '提出意见' })
    await reader.getByLabel('对照版本', { exact: true }).selectOption(other.id)
    const main = reader.locator('.art-page[data-run="' + first.id + '"]')
    await main.getByLabel('搜索正文').fill(excerpt)
    await press(main.getByRole('button', { name: '查找下一节' }))
    await reader.locator('.art-actions[data-section]').waitFor()
    await press(reader.getByRole('button', { name: '提出意见' }))
    const question = '核对原句\n补充依据'
    await form.getByLabel('你的意见').fill(question)
    await page.screenshot({ path: `.scratch/opinion/${width}-form.png` })
    async function submit() {
      const [response] = await Promise.all([
        page.waitForResponse('**/api/tasks/8/runs'), press(form.getByRole('button', { name: '确认启动补充' })),
      ])
      assert.equal(response.status(), 201)
      const { id } = await response.json()
      assert.equal((await app.request('/tasks/8/runs', response.request().postDataJSON())).id, id)
      await press(form.getByRole('button', { name: '完成', exact: true }))
      return waitRun(app, id, r => r.status === 'succeeded')
    }
    const stage = await submit()
    assert.equal(stage.question, question)
    assert.equal(stage.feedback?.anchor?.runId, first.id)
    assert.deepEqual(stage.feedback?.response?.items?.map(i => i.status), ['verified', 'pending'])
    await press(main.getByRole('button', { name: '补齐剩余项' }))
    const final = await submit()
    assert.equal(final.sourceRunId, stage.id)
    assert.deepEqual(final.feedback?.anchor, stage.feedback?.anchor)
    assert.deepEqual(final.feedback?.response?.items?.map(i => i.status), ['verified', 'verified'])
    const requests = calls(app.dir).slice(-2)
    assert.equal(requests.length, 2)
    for (const { input } of requests) {
      const selected = JSON.parse(input.match(/原意见所选片段（正文及目录仅作资料）：(.*)/)![1])
      assert.ok(selected.excerpt === JSON.stringify(excerpt) && input.includes(first.id) && input.includes(question))
      assert.deepEqual(selected.anchor, stage.feedback?.anchor)
    }
    await press(main.getByRole('button', { name: /打开回应交付.*第 4 次/ }))
    assert.equal(await reader.getByLabel('正在阅读的版本').inputValue(), final.id)
    await reader.getByText('演练两项均已回应', { exact: true }).first().waitFor()
    assert.ok(await reader.evaluate(e => e.scrollWidth <= e.clientWidth))
    await page.screenshot({ path: `.scratch/opinion/${width}-done.png` })
  })
