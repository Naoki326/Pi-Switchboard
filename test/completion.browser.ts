import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { chromium, type Locator } from 'playwright-core'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { quoteJourney } from './quote-journey.ts'

async function inView(target: Locator) {
  await target.waitFor()
  assert.ok(await target.evaluate(el => {
    const { left, right, top, bottom } = el.getBoundingClientRect()
    return left >= 0 && right <= innerWidth && [top + 1, bottom - 1].every(y =>
      el.contains(document.elementFromPoint((left + right) / 2, y)))
  }), `${await target.innerText()} 未完整露出`)
}

test('报价 V1 后复算中断，V2 来自第 3 次执行而非第 3 次交付', { timeout: 90000 }, async t => {
  const { app, v1, v2 } = await quoteJourney(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const before = calls(app.dir).length
  for (const width of [390, 1360]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 390 })
    page.setDefaultTimeout(6000)
    await page.goto(app.url)
    const recent = page.getByRole('link', { name: /已完成.*全年报价报告/ })
    await inView(recent)
    if (process.env.COMPLETION_SHOTS) await page.screenshot({ path: join(process.env.COMPLETION_SHOTS, `${width}-quote-today.png`) })
    assert.match(await recent.innerText(), /第 3 次执行.*不自动上线/)
    assert.equal(await recent.getAttribute('href'), `#desk/1/${v2.id}`)
    await recent.click()
    const done = page.getByRole('region', { name: '工作完成依据' })
    await done.waitFor()
    const record = page.getByLabel('切换执行记录')
    assert.equal(await record.inputValue(), v2.id)
    assert.match(await done.innerText(), /第 3 次执行的交付.*林深/)
    assert.match(await done.innerText(), /起点：第 3 次执行的交付/)
    assert.doesNotMatch(await page.locator('.workspace').innerText(), /第 3 次交付/)
    if (process.env.COMPLETION_SHOTS) await page.screenshot({ path: join(process.env.COMPLETION_SHOTS, `${width}-quote-done.png`) })
    await record.selectOption(v1.id)
    await done.getByText('起点：第 1 次执行的交付').waitFor()
    assert.equal(await done.getByRole('link').getAttribute('href'), `#desk/1/${v2.id}`)
    await done.getByRole('button', { name: '从选定版继续' }).click()
    const source = page.getByRole('dialog').getByLabel('起点')
    assert.equal(await source.inputValue(), v1.id)
    assert.deepEqual(await source.locator('option').evaluateAll(options => options.map(o => o.getAttribute('value'))), [v2.id, v1.id])
    assert.match(await source.innerText(), /第 3 次执行.*林深[\s\S]*第 1 次执行.*顾言/)
    await page.close()
  }
  assert.equal(calls(app.dir).length, before)
})

for (const width of [1360, 390]) test(`我只为正片选版，负责人核对后可从指定版继续 · ${width}`, { timeout: 60000 }, async t => {
  let interrupt = false
  const app = await launch(undefined, { beforeReply: async () => {
    if (interrupt) throw Error('样片制作中断')
  } })
  t.after(app.close)
  const { request } = app
  await prepare(app)
  await request('/tasks', { goal: '春日短片' })
  for (const goal of ['开场样片', '履约演练：制作正片']) await request('/tasks/1/children', { goal })
  await request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  await request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1, step: '正片', action: '按所选版本做开场', inputs: [{ source: 2, kind: 'selection' }] })
  const samples: string[] = []
  for (const requestId of ['A', 'interrupted', 'B']) {
    interrupt = requestId === 'interrupted'
    const { id } = await request('/tasks/2/runs', { requestId, agentId: 1 })
    const run = await waitRun(app, id, r => r.status === (interrupt ? 'failed' : 'succeeded'))
    if (interrupt) assert.ok(!run.submission)
    else samples.push(id)
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width === 390 })
  const reports: string[] = []
  page.on('request', req => {
    if (new URL(req.url()).pathname.endsWith('/report')) reports.push(req.url())
  })
  page.setDefaultTimeout(6500)
  const shot = async (name: string) => {
    if (process.env.COMPLETION_SHOTS) await page.screenshot({ path: join(process.env.COMPLETION_SHOTS, `${width}-${name}.png`) })
  }
  page.on('pageerror', e => t.diagnostic(e.message))
  try {
    await page.goto(app.url)
    const link = page.getByRole('link', { name: /为「正片」选版/ })
    await link.waitFor()
    assert.doesNotMatch(await page.locator('body').innerText(), /待复核|待核验交付/)
    await shot('today')
    await link.click()
    const pick = page.getByRole('button', { name: '选第 1 次执行的交付用于正片' })
    await pick.waitFor()
    await shot('pick')
    await inView(pick)
    const choices = page.getByRole('region', { name: '等待与接续' })
    const contents = choices.getByRole('link', { name: /查看内容/ })
    assert.equal(await contents.count(), 2)
    for (const [index, id] of samples.entries()) {
      const view = contents.filter({ hasText: `第 ${index === 0 ? 1 : 3} 次执行` })
      await inView(view)
      assert.equal(await view.getAttribute('href'), `#desk/2/${id}`)
    }
    assert.deepEqual(reports, [], '选版前不预取候选正文')
    await contents.filter({ hasText: '第 1 次' }).click()
    await page.getByRole('button', { name: '打开阅览器' }).waitFor()
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), samples[0])
    await page.goBack()
    await inView(pick)
    assert.equal(calls(app.dir).length, 3)
    const selection = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/dependencies'))
    await pick.click()
    assert.equal((await selection).postDataJSON().runId, samples[0])
    const more = page.getByRole('button', { name: '从选定版继续' })
    await inView(more)
    await shot('done-live')
    await page.reload()
    await inView(more)
    await page.getByText('开场沿用所选样片，字幕与画面同步。', { exact: true }).first().waitFor()
    await shot('done')
    const completed = page.getByRole('region', { name: '工作完成依据' })
    const outcome = await completed.innerText()
    assert.match(outcome, /负责人.*北辰.*核对/)
    assert.match(outcome, /不自动上线/)
    assert.match(outcome, /先填.*新要求.*提交后才启动.*保留原完成记录/)
    assert.match(outcome, /起点：第 1 次执行的交付/)
    assert.match(await choices.innerText(), /已为「正片」选定第 1 次执行的交付/)
    assert.doesNotMatch(await choices.innerText(), /等我为这一步选版/)
    const requirements = page.getByRole('region', { name: '现行要求', exact: true })
    assert.match(await requirements.innerText(), /单项证据供查阅，无需你逐项验收/)
    await requirements.getByRole('button', { name: '暂无单项复核证据' }).click()
    assert.match(await requirements.innerText(), /本次执行已收到要求，尚无复核证据/)
    assert.doesNotMatch(await requirements.innerText(), /待核对|成果已证明/)
    await shot('proof')
    const before = calls(app.dir).length
    await more.click()
    const continuation = page.getByRole('dialog', { name: '从选定版继续' })
    const original = await page.getByLabel('切换执行记录').inputValue()
    assert.equal(await continuation.getByLabel('起点').inputValue(), original)
    await continuation.getByLabel('新要求').fill('再核对开场')
    await shot('continue')
    assert.equal(calls(app.dir).length, before, '填写新要求不会启动执行')
    await page.getByRole('button', { name: '交给负责人继续' }).click()
    await page.waitForFunction(() => location.hash.startsWith('#desk/3/'))
    const state = (await request('/tasks')).find((task: {id: number}) => task.id === 3)
    assert.equal(state.runs.length, 2)
    assert.equal(state.runs[0].sourceRunId, state.runs[1].id)
    assert.equal(state.runs[1].completion.runId, original)
    assert.equal(state.runs[1].release, undefined)
    await waitRun(app, state.runs[0].id, r => r.status === 'succeeded')
    await page.goto(app.url)
    await page.getByText('近期完成').first().waitFor()
    await shot('returned')
    const recent = page.getByRole('link', { name: /已完成.*制作正片/ })
    await inView(recent)
    assert.match(await recent.innerText(), /查看交付/)
    assert.match(await recent.innerText(), /第 2 次执行.*不自动上线/)
    assert.equal(await recent.getAttribute('href'), `#desk/3/${state.runs[0].id}`)
    const family = await page.getByRole('link', { name: /春日短片/ }).innerText()
    assert.match(family, /已完成.*第 2 次执行的交付/)
    assert.doesNotMatch(family, /[\da-f]{8}-[\da-f]{4}-/)
    const after = calls(app.dir).length
    await recent.click()
    await inView(more)
    assert.equal(await page.getByLabel('切换执行记录').inputValue(), state.runs[0].id)
    await page.getByLabel('切换执行记录').selectOption(original)
    await completed.getByText('起点：第 1 次执行的交付').waitFor()
    assert.equal(await completed.getByRole('link').getAttribute('href'), `#desk/3/${state.runs[0].id}`)
    await shot('earlier')
    await more.click()
    assert.equal(await continuation.getByLabel('起点').inputValue(), original)
    assert.equal(calls(app.dir).length, after, '查看和选择较早的继续起点不启动模型')
  } catch (error) { await shot('failed'); throw error }
})
