import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { chromium } from 'playwright-core'
import type { Task } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

async function investigation(t: TestContext, width: number) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const agent = (name: string) => request('/agents', { name, role: '调查', provider: 'lab', model: 'scout' })
  const lead = await agent('顾衡')
  const { id } = await request('/tasks', { goal: '断网能否启动', criteria: '冷启动\n热启动' })
  const root = `/tasks/${id}`
  async function child(name: string, goal: string) {
    const { id: agentId } = await agent(name)
    const { id: taskId } = await request(root + '/children', { goal, ownerAgentId: agentId })
    const run = await request(`/tasks/${taskId}/runs`, { agentId, requestId: 'report' })
    return waitRun(app, run.id, r => r.status === 'succeeded')
  }
  const a = await child('甲', '无缓存断网实验')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 740 }, hasTouch: width === 320 })
  page.setDefaultTimeout(6000)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const tasks = async (): Promise<Task[]> => request('/tasks')
  const task = async (taskId = id) => (await tasks()).find(t => t.id === taskId)!
  const desk = app.url + '/#desk/' + id
  const review = page.getByRole('region', { name: '整体依据' })
  async function advance() {
    await request(root + '/team', { revision: 0, ownerAgentId: lead.id, participantIds: [] })
    const transferId = (await task()).teamChanges.at(-1)!.id
    const run = await request(root + '/runs', { requestId: 'advance', agentId: lead.id, transferId })
    return waitRun(app, run.id, r => r.status === 'succeeded')
  }
  return { app, a, child, page, button, task, desk, review, lead, root, id, advance }
}

test('本人负责时选取指定部分，未覆盖的承诺仍有缺口；只有指定单独验收才出现待办', async t => {
  const { app, a, page, button, task, desk, review } = await investigation(t, 320)
  await page.goto(desk)
  await button('复核 无缓存断网实验').click()
  const form = page.getByRole('dialog')
  await form.getByLabel('对应要求').selectOption({ label: '冷启动' })
  await form.getByLabel('处理方式').selectOption({ label: '部分采用' })
  await form.getByLabel('所用内容').fill('首次启动实测')
  await form.getByLabel('用途').fill('判断新装风险')
  await form.getByLabel('复核依据').fill('断网日志的首次超时')
  await button('记录复核').click()
  await review.getByText(/首次启动实测/).waitFor()
  assert.match(await review.innerText(), /热启动.*缺口/)
  assert.equal(await review.locator(`a[href="#desk/${a.taskId}/${a.id}"]`).count(), 1)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual((await task(a.taskId)).acceptances, [])
  assert.equal(await page.locator('nav b').count(), 0)
  await page.getByLabel('单独验收 无缓存断网实验').click()
  await page.locator('nav b').filter({ hasText: '1' }).waitFor()
  await page.goto(app.url + '/#home')
  await page.locator(`a[href="#desk/${a.taskId}/${a.id}"]`).click()
  await button('验收任务').click()
  await button('确认验收').click()
  await button('重新打开').waitFor()
  assert.equal((await task(a.taskId)).acceptedRunId, a.id)
  assert.equal((await task()).acceptedAt, null)
  assert.equal(await page.locator('nav b').count(), 0)
})

test('两条同名要求各自复核，取消其中一条不改变另一条的选择', async t => {
  const { app, root, id, task, a } = await investigation(t, 1360)
  await app.request(root + '/requirements', { key: `${id}:2`, decision: 0, text: '冷启动' })
  const items = (await task()).overall!.items.filter(item => item.text === '冷启动')
  assert.equal(items.length, 2)
  const input = { runId: a.id, requirement: '冷启动', decision: 'part', purpose: '核对', content: '日志', evidence: a.output }
  const choices = []
  for (const item of items) choices.push(await app.request(root + '/child-review', { ...input, requirementId: item.id }))
  assert.deepEqual((await task()).overall!.reviewIds, choices.map(c => c.id))
  await app.request(root + '/requirements', { key: `${id}:1`, decision: 0, text: '' })
  assert.deepEqual((await task()).overall!.reviewIds, [choices[1].id])
  await assert.rejects(app.request(root + '/child-review', { ...input, requirementId: items[0].id }), /现行要求/)
})

test('要求改回同名仍需重核，历史整体依据和验收不变', async t => {
  const { app, root, id, page, desk, review, task, advance, child } = await investigation(t, 1360)
  await child('乙', '有缓存断网实验')
  const first = await advance()
  let decision = 0
  for (const text of ['只评估热启动', '断网能否启动']) {
    const change = await app.request(root + '/requirements', { key: `${id}:0`, decision, text })
    decision = change.decision
  }
  await page.goto(desk + '/' + first.id)
  assert.match(await review.innerText(), /断网能否启动.*缺口/)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  assert.match(await basis.innerText(), /断网能否启动.*重核/)
  await app.request(root + '/accept', { runId: first.id })
  assert.equal((await task()).acceptances[0].runId, first.id)
  assert.deepEqual((await task()).runs[0].overall, first.overall)
})

test('本人复核后委派汇总，仍欠的要求与用户决定列在阶段交付中，后续改选不改写它', async t => {
  const { app, a, page, task, desk, lead, root } = await investigation(t, 320)
  const { request } = app
  await request(root + '/board', { requestId: 'decision', kind: 'decision', text: '还需核对离线安装包' })
  const input = { decision: 'part', content: '首次测量', purpose: '评估首次启动', evidence: a.output, runId: a.id, requirement: '冷启动' }
  await request(root + '/child-review', input)
  const summary = await request(root + '/runs', { requestId: 'summary', agentId: lead.id })
  await waitRun(app, summary.id, r => r.status === 'succeeded')
  await request(root + '/child-review', { ...input, content: '第二轮复核' })
  await page.goto(desk)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  const text = await basis.innerText()
  assert.match(text, /阶段成果/)
  assert.match(text, /首次测量/)
  assert.doesNotMatch(text, /第二轮复核/)
  assert.match(text, /缺口.*热启动/)
  assert.match(text, /缺口.*还需核对离线安装包/)
  assert.equal((await task()).ownerAgentId, null)
})

test('相反的独立报告按证据和适用范围综合，仅验收父任务一次，重启后仍可回到两份原始交付', async t => {
  const { app, a, child, page, button, task, desk, id, advance } = await investigation(t, 1360)
  const b = await child('乙', '有缓存断网实验')
  const result = await advance()
  assert.ok(result.output.includes(a.output) && result.output.includes(b.output), result.output)
  await page.goto(desk)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  for (const run of [a, b]) {
    await basis.locator(`a[href="#desk/${run.taskId}/${run.id}"]`).waitFor()
    assert.ok((await basis.innerText()).includes(run.output))
    assert.deepEqual((await task(run.taskId)).acceptances, [])
  }
  assert.doesNotMatch(await basis.innerText(), /缺口|阶段成果/)
  assert.equal(await page.locator('nav b').innerText(), '1')
  await button('验收任务').click()
  await button('确认验收').click()
  await button('重新打开').waitFor()
  assert.equal(await page.locator('nav b').count(), 0)
  const before = await basis.innerText()
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  await page.goto(next.url + '/#desk/' + id)
  assert.equal(await basis.innerText(), before)
  const tasks: Task[] = await next.request('/tasks')
  assert.deepEqual(tasks.flatMap(task => task.acceptances.map(a => a.runId)), [result.id])
  await basis.locator(`a[href="#desk/${a.taskId}/${a.id}"]`).click()
  await page.getByText(a.output, { exact: true }).first().waitFor()
})

test('只提一次整体意见，负责人从所读版的原始子交付返工，复核后选新版；跨周期各自保留选择', async t => {
  const { app, a, child, page, button, task, desk, advance, id } = await investigation(t, 320)
  const b = await child('乙', '有缓存断网实验')
  const first = await advance()
  const extra = await app.request(`/tasks/${a.taskId}/runs`, { agentId: a.agentId, requestId: 'extra' })
  await waitRun(app, extra.id, r => r.status === 'succeeded')
  await page.goto(desk + '/' + first.id)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  const source = (runId: string) => basis.locator(`a[href="#desk/${a.taskId}/${runId}"]`)
  await source(a.id).waitFor()
  await button('提出意见').first().click()
  const issue = '补测离线安装包'
  await page.getByLabel('你的意见').fill(issue)
  await button('确认启动补充').click()
  await button('查看执行').click()
  await page.waitForURL(url => url.hash !== `#desk/${id}/${first.id}`)
  const second = await waitRun(app, page.url().split('/').at(-1)!, r => r.status === 'succeeded')
  const revised = (await task(a.taskId)).runs[0]
  assert.equal(revised.sourceRunId, a.id)
  assert.ok(revised.question?.includes(issue))
  assert.equal(second.sourceRunId, first.id)
  assert.ok(second.output.includes(revised.output))
  assert.equal((await task(b.taskId)).runs.length, 1)
  await source(revised.id).waitFor()
  assert.equal(await source(a.id).count(), 0)
  await button('验收任务').click()
  await button('确认验收').click()
  await button('重新打开').waitFor()
  await app.request(`/tasks/${a.taskId}/accept`, { runId: a.id })
  const accepted = (await task(a.taskId)).acceptances[0]
  await app.request(`/tasks/${a.taskId}/after-accept`, { action: 'reopen', acceptanceId: accepted.id, requestId: 'again' })
  await page.reload()
  await basis.getByText(/子任务已重开.*冷启动/).waitFor()
  assert.equal((await task()).acceptedRunId, second.id)
  await page.goto(desk + '/' + first.id)
  await source(a.id).waitFor()
  await button('追问这份整体成果').click()
  await page.getByLabel('追问内容').fill('依据是什么？')
  await button('发送追问').click()
  await page.getByText('原版判断：' + a.output, { exact: true }).first().waitFor()
  const [inquiry] = await app.request('/mail')
  assert.equal(inquiry.runId, first.id)
  assert.equal(inquiry.taskId, id)
  assert.equal((await task()).runs.length, 2)
  assert.equal((await task(a.taskId)).runs.length, 3)
  await page.goto(desk)
  await page.reload()
  const later = await app.request(`/tasks/${a.taskId}/runs`, { agentId: a.agentId, requestId: 'later' })
  await waitRun(app, later.id, r => r.status === 'succeeded')
  await app.request(`/tasks/${a.taskId}/accept`, { runId: later.id })
  await button('重新打开').click()
  await button('确认重新打开').click()
  await button('请顾衡推进').waitFor()
  const record = await task(a.taskId)
  assert.equal(record.acceptedRunId, later.id)
  assert.deepEqual(record.acceptances.map(a => a.runId), [a.id, later.id])
  assert.equal((await task()).acceptances[0].runId, second.id)
  assert.equal((await task()).acceptedRunId, null)
  await app.close()
  const restarted = await launch(app.dir)
  t.after(restarted.close)
  await page.goto(`${restarted.url}/#desk/${id}/${second.id}`)
  await source(revised.id).waitFor()
  await page.goto(`${restarted.url}/#desk/${id}/${first.id}`)
  await source(a.id).waitFor()
  const history: Task[] = await restarted.request('/tasks')
  assert.deepEqual(history.find(t => t.id === id)!.acceptances.map(r => r.runId), [second.id])
  assert.deepEqual(history.find(t => t.id === a.taskId)!.acceptances.map(r => r.runId), [a.id, later.id])
})

test('子任务返工已交回后父执行失败，恢复时再次请求同一补充只复核已有交付', async t => {
  const { app, a, child, task, lead, root, advance } = await investigation(t, 1360)
  await child('乙', '有缓存断网实验')
  const original = await advance()
  const first = await app.request(root + '/runs', { requestId: 'feedback', agentId: lead.id, sourceRunId: original.id,
    question: '补测离线安装包，模拟返工后故障', transferId: original.transferId, autonomous: false })
  const failed = await waitRun(app, first.id, r => r.status === 'failed')
  assert.match(failed.error!, /模拟返工后故障/)
  const [revised] = (await task(a.taskId)).runs
  assert.equal(revised.sourceRunId, a.id)
  assert.match(revised.output, /日志 C/)
  const retry = await app.request(`/runs/${first.id}/retry`, { requestId: 'retry' })
  const recovered = await waitRun(app, retry.id, r => r.status === 'succeeded')
  assert.match(recovered.recovery!, /revise_child.*不重复执行/)
  assert.deepEqual((await task(a.taskId)).runs.map(r => r.id), [revised.id, a.id])
  assert.match(recovered.output, /日志 C/)
  const review = (await task()).overall!.reviews.find(r => r.runId === revised.id)!
  assert.ok(recovered.overall?.reviewIds.includes(review.id))
})

test('新子交付尚未复核，不能把返工回报当作整体已落实', async t => {
  const { app, a, child, page, task, desk, advance, lead, root } = await investigation(t, 1360)
  await child('乙', '有缓存断网实验')
  const first = await advance()
  const next = await app.request(root + '/runs', { requestId: 'feedback', agentId: lead.id, sourceRunId: first.id,
    question: '补测离线安装包，复核前先交阶段成果', review: { ownerChangeId: first.transferId, projectId: null, revision: null } })
  await waitRun(app, next.id, r => r.status === 'succeeded')
  const revised = (await task(a.taskId)).runs[0]
  assert.equal(revised.sourceRunId, a.id)
  await page.goto(desk + '/' + next.id)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  assert.match(await basis.innerText(), /阶段成果[\s\S]*缺口.*冷启动.*复核/)
  await basis.locator(`a[href="#desk/${a.taskId}/${a.id}"]`).waitFor()
  assert.equal(await basis.locator(`a[href="#desk/${a.taskId}/${revised.id}"]`).count(), 0)
  assert.equal((await task()).acceptedRunId, null)
})

test('原依据失效时保留影响；替代方案能填补同一要求，不靠对子任务补验收', async t => {
  const { app, a, child, page, task, desk, root, review, advance } = await investigation(t, 1360)
  await child('乙', '有缓存断网实验')
  const first = await advance()
  const replacement = await child('丙', '清除缓存断网实验')
  await page.goto(desk)
  await page.getByRole('link').filter({ hasText: '无缓存断网实验' }).filter({ hasText: '父任务已采用' }).waitFor()
  const team = (await task()).teamChanges
  await app.request(root + '/team', { revision: team.at(-1)!.id, ownerAgentId: null, participantIds: [] })
  const revise = (decision: string, evidence: string, runId = a.id) => app.request(root + '/child-review', {
    runId, decision, evidence, requirement: '冷启动', content: '冷启动复测', purpose: '复核离线条件',
  })
  await revise('supplement', '原始采样时间错误')
  await page.reload()
  const basis = page.getByRole('region', { name: '本次交付依据' })
  await basis.getByText(/原始采样时间错误.*冷启动/).waitFor()
  assert.match(await review.innerText(), /冷启动.*缺口/)
  await revise('replace', '原探索由缓存清空实验替代')
  await revise('part', replacement.output, replacement.id)
  await page.reload()
  await review.getByText(/原探索由缓存清空实验替代/).waitFor()
  assert.doesNotMatch(await review.innerText(), /冷启动.*缺口/)
  assert.equal((await task(a.taskId)).acceptances.length, 0)
  assert.equal((await task()).runs[0].id, first.id)
  await basis.locator(`a[href="#desk/${a.taskId}/${a.id}"]`).waitFor()
  await assert.rejects(revise('full', '误选父成果', first.id), /子任务交付/)
})

test('项目文档核对最终交回的树：声明核对后被覆盖的文档只能作为阶段成果，修正后再交付', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  const { request } = app
  const { id } = await request('/tasks', { projectId, goal: '核实缓存词表' })
  const root = `/tasks/${id}`
  const child = await request(root + '/children', { goal: '补充缓存术语' })
  const report = await request(`/tasks/${child.id}/runs`, { agentId, requestId: 'terms' })
  const original = await waitRun(app, report.id, r => r.status === 'succeeded', 45000)
  const team = await request(root + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = team.teamChanges[0].id
  const deliver = async (requestId: string) => {
    const run = await request(root + '/runs', { requestId, agentId, transferId })
    return waitRun(app, run.id, r => r.status === 'succeeded', 45000)
  }
  const first = await deliver('stage')
  const report1 = await request(`/runs/${first.id}/report`)
  assert.match(report1.changes.patch, /\+过时定义/)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(`${app.url}/#desk/${id}/${first.id}`)
  const basis = page.getByRole('region', { name: '本次交付依据' })
  assert.match(await basis.innerText(), /阶段成果[\s\S]*缺口.*GLOSSARY.md/)
  const fixed = await deliver('correct')
  const report2 = await request(`/runs/${fixed.id}/report`)
  assert.match(report2.changes.patch, /\+缓存：已保存的启动结果/)
  await page.reload()
  await page.goto(`${app.url}/#desk/${id}/${fixed.id}`)
  await basis.getByText(/已核实.*GLOSSARY.md/).waitFor()
  assert.doesNotMatch(await basis.innerText(), /阶段成果|缺口/)
  assert.ok((await basis.innerText()).includes(original.revision!))
  assert.ok((await basis.innerText()).includes(fixed.revision!))
  assert.equal(existsSync(join(app.project, 'GLOSSARY.md')), false)
})
